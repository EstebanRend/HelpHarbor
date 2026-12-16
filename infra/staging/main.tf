locals {
  api_host = "api.${var.domain}"
  web_url  = "https://${var.domain}"
  api_url  = "https://${local.api_host}"

  # Flex clusters are replica sets, so transactions and change streams work as in Compose.
  mongo_host = trimprefix(mongodbatlas_flex_cluster.main.connection_strings.standard_srv, "mongodb+srv://")
  mongodb_uri = format(
    "mongodb+srv://%s:%s@%s/helpharbor?retryWrites=true&w=majority&appName=%s",
    mongodbatlas_database_user.api.username,
    random_password.mongodb.result,
    local.mongo_host,
    var.name,
  )

  registry_credential_id = var.registry_username == "" ? null : render_registry_credential.images[0].id
}

# --- MongoDB Atlas ----------------------------------------------------------

resource "mongodbatlas_project" "main" {
  name   = var.name
  org_id = var.atlas_org_id
}

resource "mongodbatlas_flex_cluster" "main" {
  project_id = mongodbatlas_project.main.id
  name       = var.name
  provider_settings = {
    backing_provider_name = "AWS"
    region_name           = var.atlas_region
  }
  termination_protection_enabled = true
}

resource "random_password" "mongodb" {
  length  = 40
  special = false # goes into a connection string unescaped
}

resource "mongodbatlas_database_user" "api" {
  project_id         = mongodbatlas_project.main.id
  auth_database_name = "admin"
  username           = "helpharbor-api"
  password           = random_password.mongodb.result

  # Only the application database, no cluster-wide roles. dbAdmin is needed
  # because the index step re-applies collection validators (collMod).
  roles {
    role_name     = "readWrite"
    database_name = "helpharbor"
  }
  roles {
    role_name     = "dbAdmin"
    database_name = "helpharbor"
  }
  scopes {
    name = mongodbatlas_flex_cluster.main.name
    type = "CLUSTER"
  }
}

resource "mongodbatlas_project_ip_access_list" "render" {
  for_each   = toset(var.render_outbound_cidrs)
  project_id = mongodbatlas_project.main.id
  cidr_block = each.value
  comment    = "Render ${var.render_region} outbound"
}

# --- Render -----------------------------------------------------------------

resource "render_project" "main" {
  name = var.name
  environments = {
    staging = {
      name             = "staging"
      protected_status = "unprotected"
      network_isolated = true
    }
  }
}

# BullMQ needs noeviction: an evicted job key would silently lose work.
resource "render_keyvalue" "redis" {
  name              = "${var.name}-redis"
  region            = var.render_region
  plan              = "starter"
  max_memory_policy = "noeviction"
  persistence_mode  = "journal_snapshot"
  environment_id    = render_project.main.environments["staging"].id
  # No ip_allow_list: reachable only on the private network.
}

resource "random_password" "inbound_webhook" {
  length  = 64
  special = false
}

resource "render_registry_credential" "images" {
  count      = var.registry_username == "" ? 0 : 1
  name       = "${var.name}-registry"
  registry   = "GITHUB"
  username   = var.registry_username
  auth_token = var.registry_token
}

resource "render_web_service" "api" {
  name              = "${var.name}-api"
  region            = var.render_region
  plan              = var.service_plan
  num_instances     = 1
  environment_id    = render_project.main.environments["staging"].id
  health_check_path = "/api/v1/health"
  # Creates collections, validators and indexes and verifies them; a failure stops the release.
  pre_deploy_command         = "node dist/database/indexes-cli.js"
  max_shutdown_delay_seconds = 30

  runtime_source = {
    image = {
      image_url              = "${var.image_repository}/helpharbor-api"
      tag                    = var.image_tag
      registry_credential_id = local.registry_credential_id
    }
  }

  custom_domains = [{ name = local.api_host }]

  # Failed deploys and crashed instances e-mail the workspace owner.
  notification_override = {
    notifications_to_send = "failure"
  }

  env_vars = {
    NODE_ENV               = { value = "production" }
    APP_VERSION            = { value = var.image_tag }
    API_PORT               = { value = "4000" }
    WEB_ORIGIN             = { value = local.web_url }
    COOKIE_SECURE          = { value = "true" }
    MONGODB_URI            = { value = local.mongodb_uri }
    REDIS_URL              = { value = render_keyvalue.redis.connection_info.internal_connection_string }
    INBOUND_WEBHOOK_SECRET = { value = random_password.inbound_webhook.result }
    INBOUND_EMAIL_DOMAIN   = { value = "inbound.${var.domain}" }
    AI_PROVIDER            = { value = var.ai_provider }
    AI_TRIAGE_QUEUE        = { value = "bullmq" }
    LOG_FORMAT             = { value = "json" }
    REALTIME_REDIS         = { value = "true" }
  }
}

resource "render_web_service" "web" {
  name              = "${var.name}-web"
  region            = var.render_region
  plan              = var.service_plan
  num_instances     = 1
  environment_id    = render_project.main.environments["staging"].id
  health_check_path = "/healthz"

  runtime_source = {
    image = {
      # Built with --build-arg API_BASE_URL=https://api.<domain> (the `/api/*` rewrite is fixed at build time).
      image_url              = "${var.image_repository}/helpharbor-web"
      tag                    = var.image_tag
      registry_credential_id = local.registry_credential_id
    }
  }

  custom_domains = [{ name = var.domain }]

  notification_override = {
    notifications_to_send = "failure"
  }

  env_vars = {
    NODE_ENV     = { value = "production" }
    PORT         = { value = "3000" }
    API_BASE_URL = { value = local.api_url }
  }

  depends_on = [render_web_service.api]
}
