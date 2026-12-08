variable "name_prefix" {}

# ---------------------------------------------------------------------------
# Secrets — placeholders; populate via AWS Console or CLI after first apply
# ---------------------------------------------------------------------------

resource "aws_secretsmanager_secret" "db_password" {
  name                    = "${var.name_prefix}/db-password"
  recovery_window_in_days = 7
}

resource "aws_secretsmanager_secret" "db_url" {
  name                    = "${var.name_prefix}/db-url"
  recovery_window_in_days = 7
}

resource "aws_secretsmanager_secret" "jwt_secret" {
  name                    = "${var.name_prefix}/jwt-secret"
  recovery_window_in_days = 7
}

resource "aws_secretsmanager_secret" "token_encryption_key" {
  name                    = "${var.name_prefix}/token-encryption-key"
  recovery_window_in_days = 7
}

resource "aws_secretsmanager_secret" "bot_launcher_api_key" {
  name                    = "${var.name_prefix}/bot-launcher-api-key"
  recovery_window_in_days = 7
}

resource "aws_secretsmanager_secret" "google_credentials" {
  name                    = "${var.name_prefix}/google-credentials"
  recovery_window_in_days = 7
  description             = "Google OAuth client_id + client_secret JSON"
}

# ---------------------------------------------------------------------------
# Google Bot Account Pool
# Each secret = one bot Google account:
# { "email": "...", "password": "...", "auth_json_b64": "base64(auth.json)" }
# 20 accounts = safe headroom for 100 concurrent bots (5 slots per account)
# ---------------------------------------------------------------------------
locals {
  bot_account_count = 20
}

resource "aws_secretsmanager_secret" "google_bot_account" {
  count                   = local.bot_account_count
  name                    = "${var.name_prefix}/google-bot-account-${count.index}"
  recovery_window_in_days = 7
  description             = "Google Meet bot account ${count.index}"
}

output "db_password_arn"          { value = aws_secretsmanager_secret.db_password.arn }
output "db_url_arn"               { value = aws_secretsmanager_secret.db_url.arn }
output "jwt_secret_arn"           { value = aws_secretsmanager_secret.jwt_secret.arn }
output "token_encryption_key_arn" { value = aws_secretsmanager_secret.token_encryption_key.arn }
output "bot_launcher_api_key_arn" { value = aws_secretsmanager_secret.bot_launcher_api_key.arn }
output "google_credentials_arn"   { value = aws_secretsmanager_secret.google_credentials.arn }
output "google_bot_account_arns"  { value = aws_secretsmanager_secret.google_bot_account[*].arn }
