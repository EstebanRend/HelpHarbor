# Plans the staging stack against mocked providers: no cloud accounts or
# credentials needed, so CI runs it on every change (`terraform test`).

mock_provider "mongodbatlas" {
  mock_resource "mongodbatlas_flex_cluster" {
    defaults = {
      connection_strings = {
        standard     = "mongodb://staging-shard-00-00.abcde.mongodb.net:27017"
        standard_srv = "mongodb+srv://helpharbor-staging.abcde.mongodb.net"
      }
    }
  }
}

mock_provider "render" {
  mock_resource "render_keyvalue" {
    defaults = {
      connection_info = {
        internal_connection_string = "redis://red-staging:6379"
      }
    }
  }
}

mock_provider "random" {
  mock_resource "random_password" {
    defaults = {
      result = "generatedsecretvalue0123456789"
    }
  }
}

variables {
  atlas_org_id          = "000000000000000000000000"
  domain                = "staging.helpharbor.example"
  image_repository      = "ghcr.io/example"
  image_tag             = "ac3ca84"
  render_outbound_cidrs = ["203.0.113.0/24"]
}

run "wires_the_services_together" {
  command = apply

  assert {
    condition     = render_web_service.api.env_vars["MONGODB_URI"].value == "mongodb+srv://helpharbor-api:generatedsecretvalue0123456789@helpharbor-staging.abcde.mongodb.net/helpharbor?retryWrites=true&w=majority&appName=helpharbor-staging"
    error_message = "the API must get an SRV connection string for the helpharbor database"
  }
  assert {
    condition     = render_web_service.api.env_vars["REDIS_URL"].value == "redis://red-staging:6379"
    error_message = "the API must use the private Key Value connection string"
  }
  assert {
    condition     = render_web_service.api.env_vars["WEB_ORIGIN"].value == "https://staging.helpharbor.example" && render_web_service.api.env_vars["COOKIE_SECURE"].value == "true"
    error_message = "the API must accept the HTTPS web origin and set Secure cookies"
  }
  assert {
    condition     = render_web_service.web.env_vars["API_BASE_URL"].value == "https://api.staging.helpharbor.example"
    error_message = "the web app must call the API at api.<domain>"
  }
  assert {
    condition     = render_web_service.api.env_vars["AI_PROVIDER"].value == "mock"
    error_message = "staging runs AI on the mock provider"
  }
  assert {
    condition     = render_web_service.api.pre_deploy_command == "node dist/database/indexes-cli.js"
    error_message = "indexes must be applied and verified before each release"
  }
  assert {
    condition     = render_web_service.api.runtime_source.image.tag == "ac3ca84" && render_web_service.web.runtime_source.image.tag == "ac3ca84"
    error_message = "both services deploy the same image tag"
  }
  assert {
    condition     = render_keyvalue.redis.max_memory_policy == "noeviction"
    error_message = "BullMQ needs noeviction"
  }
  assert {
    condition     = length(render_registry_credential.images) == 0 && render_web_service.api.runtime_source.image.registry_credential_id == null
    error_message = "public images need no registry credential"
  }
  assert {
    condition     = toset([for r in mongodbatlas_database_user.api.roles : "${r.role_name}@${r.database_name}"]) == toset(["readWrite@helpharbor", "dbAdmin@helpharbor"])
    error_message = "the database user gets roles on the application database only"
  }
  assert {
    condition     = keys(mongodbatlas_project_ip_access_list.render) == ["203.0.113.0/24"]
    error_message = "only the Render outbound ranges may reach the database"
  }
}

run "private_images_get_a_registry_credential" {
  command = apply

  variables {
    registry_username = "deploy-bot"
    registry_token    = "read-only-token"
  }

  assert {
    condition     = length(render_registry_credential.images) == 1 && render_web_service.web.runtime_source.image.registry_credential_id == render_registry_credential.images[0].id
    error_message = "private images must be pulled with the registry credential"
  }
}

run "refuses_a_moving_tag" {
  command = plan
  variables {
    image_tag = "latest"
  }
  expect_failures = [var.image_tag]
}

run "refuses_an_open_database" {
  command = plan
  variables {
    render_outbound_cidrs = ["0.0.0.0/0"]
  }
  expect_failures = [var.render_outbound_cidrs]
}

run "refuses_a_hosted_model" {
  command = plan
  variables {
    ai_provider = "hosted"
  }
  expect_failures = [var.ai_provider]
}

run "staging_has_no_demo_reset" {
  command = apply

  assert {
    condition     = length(render_cron_job.demo_reset) == 0
    error_message = "only the public demo resets its database"
  }
  assert {
    condition     = render_web_service.api.notification_override.notifications_to_send == "failure" && render_web_service.web.notification_override.notifications_to_send == "failure"
    error_message = "failed deploys and crashes must notify the owner"
  }
  assert {
    condition     = output.demo_smoke_command == "node scripts/demo-smoke.mjs --web https://staging.helpharbor.example --api https://api.staging.helpharbor.example"
    error_message = "the smoke command must target this deployment"
  }
}

run "public_demo_resets_nightly" {
  command = apply

  variables {
    public_demo   = true
    demo_password = "harbor-demo-2026"
  }

  assert {
    condition     = length(render_cron_job.demo_reset) == 1 && render_cron_job.demo_reset[0].schedule == "0 4 * * *"
    error_message = "the public demo must be reset every night"
  }
  assert {
    condition     = render_cron_job.demo_reset[0].start_command == "node dist/seed/seed.js --reset --allow-remote"
    error_message = "the reset runs the seed CLI from the API image"
  }
  assert {
    condition     = render_cron_job.demo_reset[0].runtime_source.image.tag == render_web_service.api.runtime_source.image.tag
    error_message = "the reset must run the same release as the API"
  }
  assert {
    condition     = render_cron_job.demo_reset[0].env_vars["MONGODB_URI"].value == render_web_service.api.env_vars["MONGODB_URI"].value && render_cron_job.demo_reset[0].env_vars["SEED_DEMO_PASSWORD"].value == "harbor-demo-2026"
    error_message = "the reset seeds the API's database with the demo password"
  }
  assert {
    condition     = !contains(keys(render_cron_job.demo_reset[0].env_vars), "NODE_ENV")
    error_message = "the seed refuses NODE_ENV=production, so the reset job must not set it"
  }
  assert {
    condition     = render_web_service.api.env_vars["AI_PROVIDER"].value == "mock"
    error_message = "the public demo runs AI on the mock provider"
  }
}

run "public_demo_needs_a_usable_password" {
  command = plan
  variables {
    public_demo   = true
    demo_password = "change-me-please"
  }
  expect_failures = [var.demo_password]
}

run "refuses_a_bad_reset_schedule" {
  command = plan
  variables {
    demo_reset_schedule = "nightly"
  }
  expect_failures = [var.demo_reset_schedule]
}
