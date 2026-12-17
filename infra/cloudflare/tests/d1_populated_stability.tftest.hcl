mock_provider "cloudflare" {
  mock_resource "cloudflare_d1_database" {
    defaults = {
      file_size        = 65536
      num_tables       = 8
      version          = "production"
      read_replication = { mode = "auto" }
    }
  }
}

variables {
  account_id       = "00000000000000000000000000000000"
  worker_name      = "demo-worker"
  d1_data_name     = "demo-data"
  d1_auth_name     = "demo-auth"
  oauth_kv_title   = "demo-oauth"
  d1_location_hint = "apac"
}

run "create_populated_databases" {
  command = apply
}

run "unchanged_populated_databases" {
  command = plan
  assert {
    condition = alltrue([
      for db in [cloudflare_d1_database.data, cloudflare_d1_database.auth] :
      db.file_size == 65536 && db.num_tables == 8 && db.version == "production" && db.read_replication.mode == "auto"
    ])
    error_message = "データ投入済みの D1 の計算値と既存のレプリカ設定を保持します。"
  }
  assert {
    condition     = cloudflare_d1_database.data.id == run.create_populated_databases.d1_data_id && cloudflare_d1_database.auth.id == run.create_populated_databases.d1_auth_id
    error_message = "データ投入済みの両 D1 の ID を保持します。"
  }
}
