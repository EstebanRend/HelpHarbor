terraform {
  required_version = ">= 1.10"

  required_providers {
    mongodbatlas = {
      source  = "mongodb/mongodbatlas"
      version = "~> 2.23"
    }
    render = {
      source  = "render-oss/render"
      version = "~> 1.9"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.9"
    }
  }

  # State holds generated secrets (database password, webhook secret), so it
  # must live in an encrypted, access-controlled bucket — never in the repository.
  # Settings come from a file outside git: terraform init -backend-config=backend.hcl
  backend "s3" {}
}

# Credentials come from the environment, never from files in the repository:
#   Atlas:  MONGODB_ATLAS_CLIENT_ID / MONGODB_ATLAS_CLIENT_SECRET (service account)
#   Render: RENDER_API_KEY / RENDER_OWNER_ID
provider "mongodbatlas" {}

provider "render" {
  # Lets the web service start only after the API release (and its index step) is live.
  wait_for_deploy_completion = true
}
