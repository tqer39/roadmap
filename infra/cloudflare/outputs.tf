output "worker_id" {
  value = cloudflare_worker.app.id
}

output "worker_deployed_on" {
  value = cloudflare_worker.app.deployed_on
}

output "d1_data_id" {
  value = cloudflare_d1_database.data.id
}

output "d1_auth_id" {
  value = cloudflare_d1_database.auth.id
}

output "oauth_kv_id" {
  value = cloudflare_workers_kv_namespace.oauth.id
}

output "custom_domain" {
  value = var.custom_domain
}
