terraform {
  required_version = ">= 1.10, < 2.0"
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "5.30.0"
    }
  }
}

# 認証は子プロセスの CLOUDFLARE_API_TOKEN だけで受け、state に値を持たない。
provider "cloudflare" {}
