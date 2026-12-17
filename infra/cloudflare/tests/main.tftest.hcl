mock_provider "cloudflare" {}

variables {
  account_id       = "00000000000000000000000000000000"
  worker_name      = "demo-worker"
  d1_data_name     = "demo-data"
  d1_auth_name     = "demo-auth"
  oauth_kv_title   = "demo-oauth"
  d1_location_hint = "apac"
}

run "without_domain" {
  command = plan
  assert {
    condition     = length(cloudflare_workers_custom_domain.app) == 0
    error_message = "未指定の Custom Domain を作ってはいけません。"
  }
  assert {
    condition     = !cloudflare_worker.app.subdomain.enabled && !cloudflare_worker.app.subdomain.previews_enabled
    error_message = "作成時は workers.dev と preview URL を止めます。"
  }
  assert {
    condition     = cloudflare_d1_database.data.primary_location_hint == "apac" && cloudflare_d1_database.auth.primary_location_hint == "apac"
    error_message = "両方の D1 の場所の希望を apac にします。"
  }
}

run "with_domain" {
  command = plan
  variables {
    custom_domain = "app.example.com"
    zone_id       = "11111111111111111111111111111111"
  }
  assert {
    condition     = length(cloudflare_workers_custom_domain.app) == 1 && cloudflare_workers_custom_domain.app[0].service == cloudflare_worker.app.name
    error_message = "Custom Domain を作成した Worker につなぎます。"
  }
}

run "missing_zone" {
  command = plan
  variables {
    custom_domain = "app.example.com"
  }
  expect_failures = [var.custom_domain]
}

run "empty_zone" {
  command = plan
  variables {
    custom_domain = "app.example.com"
    zone_id       = " "
  }
  expect_failures = [var.custom_domain]
}
