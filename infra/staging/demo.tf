# --- Public demo reset --------------------------------------------------------
#
# With public_demo = true, visitors sign in with a published password and can
# change anything their role allows. A cron job running the API image drops the
# database and seeds it again every night (`seed.js --reset --allow-remote`),
# so the demo always starts from the same synthetic data. The seed refuses
# NODE_ENV=production, which is why this job does not set it.

resource "render_cron_job" "demo_reset" {
  count          = var.public_demo ? 1 : 0
  name           = "${var.name}-demo-reset"
  region         = var.render_region
  plan           = "starter"
  schedule       = var.demo_reset_schedule
  environment_id = render_project.main.environments["staging"].id
  start_command  = "node dist/seed/seed.js --reset --allow-remote"

  runtime_source = {
    image = {
      image_url              = "${var.image_repository}/helpharbor-api"
      tag                    = var.image_tag
      registry_credential_id = local.registry_credential_id
    }
  }

  env_vars = {
    MONGODB_URI        = { value = local.mongodb_uri }
    SEED_DEMO_PASSWORD = { value = var.demo_password }
  }

  # A failed reset leaves yesterday's data in place; the owner hears about it.
  notification_override = {
    notifications_to_send = "failure"
  }

  depends_on = [render_web_service.api]
}
