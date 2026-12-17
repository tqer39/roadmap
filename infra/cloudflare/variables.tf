variable "account_id" {
  type        = string
  description = "実行時に渡す Cloudflare のアカウント ID"
  nullable    = false
}

variable "worker_name" {
  type = string
}

variable "d1_data_name" {
  type = string
}

variable "d1_auth_name" {
  type = string
}

variable "oauth_kv_title" {
  type = string
}

variable "d1_location_hint" {
  type        = string
  description = "作成時だけの配置の希望。東京を保証しない。null なら指定しない"
}

variable "custom_domain" {
  type    = string
  default = null

  validation {
    condition     = var.custom_domain == null || try(length(trimspace(var.zone_id)) > 0, false)
    error_message = "custom_domain を指定するときは zone_id が必要です。"
  }
}

variable "zone_id" {
  type    = string
  default = null
}
