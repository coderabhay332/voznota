terraform {
  required_version = ">= 1.6"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }

  # Remote state — create this bucket manually once before first apply
  backend "s3" {
    bucket  = "voznota-tfstate"
    key     = "prod/terraform.tfstate"
    region  = "sa-east-1"
    encrypt = true
  }
}

provider "aws" {
  region = var.aws_region
}

# ---------------------------------------------------------------------------
# Networking
# ---------------------------------------------------------------------------
module "networking" {
  source      = "./modules/networking"
  name_prefix = var.name_prefix
  vpc_cidr    = var.vpc_cidr
}

# ---------------------------------------------------------------------------
# ECR — one repo per image
# ---------------------------------------------------------------------------
module "ecr" {
  source      = "./modules/ecr"
  name_prefix = var.name_prefix
}

# ---------------------------------------------------------------------------
# Secrets Manager
# ---------------------------------------------------------------------------
module "secrets" {
  source      = "./modules/secrets"
  name_prefix = var.name_prefix
}

# ---------------------------------------------------------------------------
# RDS PostgreSQL
# ---------------------------------------------------------------------------
module "rds" {
  source            = "./modules/rds"
  name_prefix       = var.name_prefix
  vpc_id            = module.networking.vpc_id
  private_subnet_ids = module.networking.private_subnet_ids
  allowed_sg_ids    = [module.ecs_bot_fleet.launcher_sg_id, module.ecs_bot_fleet.backend_sg_id]
  db_password_secret_arn = module.secrets.db_password_arn
}

# ---------------------------------------------------------------------------
# SQS — transcription job queue
# ---------------------------------------------------------------------------
module "sqs" {
  source      = "./modules/sqs"
  name_prefix = var.name_prefix
}

# ---------------------------------------------------------------------------
# ECS Bot Fleet (backend + launcher + bot task definition)
# ---------------------------------------------------------------------------
module "ecs_bot_fleet" {
  source      = "./modules/ecs-bot-fleet"
  name_prefix = var.name_prefix

  vpc_id              = module.networking.vpc_id
  public_subnet_ids   = module.networking.public_subnet_ids
  private_subnet_ids  = module.networking.private_subnet_ids

  backend_image    = "${module.ecr.backend_repo_url}:latest"
  launcher_image   = "${module.ecr.launcher_repo_url}:latest"
  bot_image        = "${module.ecr.bot_repo_url}:latest"

  db_url_secret_arn         = module.secrets.db_url_arn
  jwt_secret_arn            = module.secrets.jwt_secret_arn
  token_encryption_key_arn  = module.secrets.token_encryption_key_arn
  bot_launcher_api_key_arn  = module.secrets.bot_launcher_api_key_arn
  google_credentials_arn    = module.secrets.google_credentials_arn

  # Google bot account pool ARNs (one secret per account, stored as JSON {email, password, auth_json_b64})
  google_bot_accounts_arns  = module.secrets.google_bot_account_arns

  sqs_queue_url   = module.sqs.queue_url
  sqs_queue_arn   = module.sqs.queue_arn

  aws_region      = var.aws_region

  # Scaling
  launcher_desired_count  = var.launcher_desired_count
  backend_desired_count   = var.backend_desired_count
  bot_ec2_min_capacity    = var.bot_ec2_min_capacity
  bot_ec2_max_capacity    = var.bot_ec2_max_capacity
  bots_per_ec2_instance   = var.bots_per_ec2_instance
}
