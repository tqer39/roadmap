# bucket・key・region は実行時に -backend-config で渡す。
terraform {
  backend "s3" {
    encrypt      = true
    use_lockfile = true
  }
}
