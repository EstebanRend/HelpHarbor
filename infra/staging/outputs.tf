output "web_url" {
  value = local.web_url
}

output "api_url" {
  value = local.api_url
}

output "dns_records" {
  description = "CNAME records to create at the DNS provider before HTTPS certificates can be issued."
  value = {
    (var.domain)     = "${render_web_service.web.slug}.onrender.com"
    (local.api_host) = "${render_web_service.api.slug}.onrender.com"
  }
}

output "inbound_webhook_secret" {
  description = "Signs POST /api/v1/inbound/email; give it to the mail provider and the staging E2E run."
  value       = random_password.inbound_webhook.result
  sensitive   = true
}

output "mongodb_uri" {
  description = "For the index check and seed run from an operator machine (its IP must be in the access list)."
  value       = local.mongodb_uri
  sensitive   = true
}
