variable "name" {
  description = "Prefix for every resource name."
  type        = string
  default     = "helpharbor-staging"
}

variable "atlas_org_id" {
  description = "MongoDB Atlas organization that owns the staging project."
  type        = string
}

variable "atlas_region" {
  description = "Atlas region for the Flex cluster; keep it close to render_region."
  type        = string
  default     = "US_EAST_1"
}

variable "render_region" {
  description = "Render region for the services and Key Value (Redis)."
  type        = string
  default     = "virginia"
  validation {
    condition     = contains(["frankfurt", "ohio", "oregon", "singapore", "virginia"], var.render_region)
    error_message = "render_region must be one of frankfurt, ohio, oregon, singapore, virginia."
  }
}

variable "render_outbound_cidrs" {
  description = "Outbound IP ranges of the Render region (Dashboard → service → Connect → Outbound). Only these may reach the database."
  type        = list(string)
  validation {
    condition     = length(var.render_outbound_cidrs) > 0 && alltrue([for c in var.render_outbound_cidrs : can(cidrhost(c, 0))]) && !contains(var.render_outbound_cidrs, "0.0.0.0/0")
    error_message = "List the region's outbound CIDR blocks; 0.0.0.0/0 is not allowed."
  }
}

variable "domain" {
  description = "Staging web hostname, e.g. staging.helpharbor.example. The API is served at api.<domain>."
  type        = string
  validation {
    condition     = can(regex("^[a-z0-9-]+(\\.[a-z0-9-]+)+$", var.domain))
    error_message = "domain must be a lowercase host name."
  }
}

variable "image_repository" {
  description = "Container registry path without the image name, e.g. ghcr.io/<owner>."
  type        = string
}

variable "image_tag" {
  description = "Tag of both images to deploy (the git commit SHA). Rolling back = applying an earlier tag."
  type        = string
  validation {
    condition     = can(regex("^[0-9a-f]{7,40}$", var.image_tag))
    error_message = "image_tag must be a git commit SHA, so every deploy is traceable and repeatable."
  }
}

variable "registry_username" {
  description = "Registry user for pulling private images (set registry_token too); leave empty for public images."
  type        = string
  default     = ""
}

variable "registry_token" {
  description = "Read-only registry token (GitHub: a token with read:packages)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "ai_provider" {
  description = "AI triage provider. Staging runs on the deterministic mock."
  type        = string
  default     = "mock"
  validation {
    condition     = contains(["mock", "off"], var.ai_provider)
    error_message = "Staging only runs AI_PROVIDER=mock or off; a hosted model needs its own review first."
  }
}

variable "service_plan" {
  description = "Render instance type for the API and web services."
  type        = string
  default     = "starter"
}

# --- Public demo ------------------------------------------------------------

variable "public_demo" {
  description = "Run this stack as the public demo: anyone may sign in with the published demo password, so the database is reset to the seed every night."
  type        = bool
  default     = false
}

variable "demo_password" {
  description = "Password of every demo account on the public demo. It is published, so it protects nothing; it only has to pass the seed's own checks. Required when public_demo is true."
  type        = string
  default     = ""
  sensitive   = true
  validation {
    condition     = !var.public_demo || (length(var.demo_password) >= 12 && !anytrue([for p in ["change-me", "changeme", "password"] : startswith(lower(var.demo_password), p)]))
    error_message = "With public_demo, demo_password must have at least 12 characters and must not start with a template value (change-me, password)."
  }
}

variable "demo_reset_schedule" {
  description = "Cron schedule (UTC) of the nightly demo reset."
  type        = string
  default     = "0 4 * * *"
  validation {
    condition     = length(split(" ", trimspace(var.demo_reset_schedule))) == 5
    error_message = "demo_reset_schedule must be a five-field cron expression."
  }
}
