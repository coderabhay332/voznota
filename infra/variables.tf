variable "aws_region" {
  description = "Primary AWS region"
  default     = "sa-east-1"
}

variable "name_prefix" {
  description = "Prefix for all resource names"
  default     = "voznota"
}

variable "vpc_cidr" {
  default = "10.0.0.0/16"
}

# Backend API — Fargate tasks
variable "backend_desired_count" {
  description = "Number of backend API tasks"
  default     = 2
}

# Launcher — Fargate tasks (each launcher handles ~20 concurrent bots)
variable "launcher_desired_count" {
  description = "Number of launcher tasks (1 per ~20 bots)"
  default     = 1
}

# Bot EC2 fleet — ECS on EC2 (not Fargate — Chromium needs /dev/shm)
variable "bot_ec2_min_capacity" {
  description = "Minimum EC2 instances in bot fleet"
  default     = 0  # scale to zero at night
}

variable "bot_ec2_max_capacity" {
  description = "Maximum EC2 instances in bot fleet"
  default     = 20 # 20 × 5 bots = 100 concurrent
}

variable "bots_per_ec2_instance" {
  description = "Max bot containers per EC2 instance (t3.xlarge = 5)"
  default     = 5
}
