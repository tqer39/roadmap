resource "cloudflare_worker" "app" {
  account_id = var.account_id
  name       = var.worker_name
  subdomain  = { enabled = false, previews_enabled = false }

  lifecycle {
    prevent_destroy = true
    # デプロイで wrangler が変える設定を戻さないため。
    ignore_changes = [subdomain, observability, logpush, tags, tail_consumers, previews_base_config]
  }
}

resource "cloudflare_d1_database" "data" {
  account_id            = var.account_id
  name                  = var.d1_data_name
  primary_location_hint = var.d1_location_hint
  lifecycle {
    prevent_destroy = true
    # v5.30.0 は未指定の read_replication から恒常差分を作る（provider issue #7522）。
    # レプリカの運用は管理対象に加えず、既存の disabled / auto を保持する。
    ignore_changes = [read_replication]
  }
}

resource "cloudflare_d1_database" "auth" {
  account_id            = var.account_id
  name                  = var.d1_auth_name
  primary_location_hint = var.d1_location_hint
  lifecycle {
    prevent_destroy = true
    # data と同じく、既存のレプリカ設定を戻さず provider の恒常差分を避ける。
    ignore_changes = [read_replication]
  }
}

resource "cloudflare_workers_kv_namespace" "oauth" {
  account_id = var.account_id
  title      = var.oauth_kv_title
  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_workers_custom_domain" "app" {
  count      = var.custom_domain == null ? 0 : 1
  account_id = var.account_id
  hostname   = var.custom_domain
  service    = cloudflare_worker.app.name
  zone_id    = var.zone_id
  lifecycle {
    prevent_destroy = true
  }
}
