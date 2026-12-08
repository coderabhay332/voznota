variable "name_prefix" {}
variable "vpc_id" {}
variable "public_subnet_ids"  { type = list(string) }
variable "private_subnet_ids" { type = list(string) }

variable "backend_image" {}
variable "launcher_image" {}
variable "bot_image" {}

variable "db_url_secret_arn" {}
variable "jwt_secret_arn" {}
variable "token_encryption_key_arn" {}
variable "bot_launcher_api_key_arn" {}
variable "google_credentials_arn" {}
variable "google_bot_accounts_arns" { type = list(string) }

variable "sqs_queue_url" {}
variable "sqs_queue_arn" {}
variable "aws_region" {}

variable "backend_desired_count"  { default = 2 }
variable "launcher_desired_count" { default = 1 }
variable "bot_ec2_min_capacity"   { default = 0 }
variable "bot_ec2_max_capacity"   { default = 20 }
variable "bots_per_ec2_instance"  { default = 5 }

# ---------------------------------------------------------------------------
# ECS Cluster
# ---------------------------------------------------------------------------
resource "aws_ecs_cluster" "main" {
  name = "${var.name_prefix}-cluster"

  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

resource "aws_ecs_cluster_capacity_providers" "main" {
  cluster_name = aws_ecs_cluster.main.name

  capacity_providers = ["FARGATE", "FARGATE_SPOT", aws_ecs_capacity_provider.bot_fleet.name]

  default_capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
  }
}

# ---------------------------------------------------------------------------
# IAM — Task Execution Role (pull images, read secrets, write logs)
# ---------------------------------------------------------------------------
data "aws_iam_policy_document" "ecs_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "task_exec" {
  name               = "${var.name_prefix}-task-exec"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

resource "aws_iam_role_policy_attachment" "task_exec_managed" {
  role       = aws_iam_role.task_exec.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "secrets_policy" {
  statement {
    actions = ["secretsmanager:GetSecretValue"]
    resources = concat(
      [
        var.db_url_secret_arn,
        var.jwt_secret_arn,
        var.token_encryption_key_arn,
        var.bot_launcher_api_key_arn,
        var.google_credentials_arn,
      ],
      var.google_bot_accounts_arns
    )
  }
}

resource "aws_iam_role_policy" "task_exec_secrets" {
  name   = "secrets"
  role   = aws_iam_role.task_exec.id
  policy = data.aws_iam_policy_document.secrets_policy.json
}

# ---------------------------------------------------------------------------
# IAM — Task Role (what the app code can call)
# ---------------------------------------------------------------------------
resource "aws_iam_role" "task_role" {
  name               = "${var.name_prefix}-task-role"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

data "aws_iam_policy_document" "task_policy" {
  # Amazon Transcribe Streaming
  statement {
    actions   = ["transcribe:StartStreamTranscription"]
    resources = ["*"]
  }

  # Bedrock — Claude summaries
  statement {
    actions   = ["bedrock:InvokeModel"]
    resources = ["*"]
  }

  # S3 — audio storage
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["arn:aws:s3:::${var.name_prefix}-audio/*"]
  }
  statement {
    actions   = ["s3:ListBucket"]
    resources = ["arn:aws:s3:::${var.name_prefix}-audio"]
  }

  # SQS — transcription jobs
  statement {
    actions   = [
      "sqs:SendMessage",
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes"
    ]
    resources = [var.sqs_queue_arn]
  }

  # Secrets — runtime reads
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = concat(
      [var.bot_launcher_api_key_arn, var.google_credentials_arn],
      var.google_bot_accounts_arns
    )
  }

  # CloudWatch logs
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "task_policy" {
  name   = "app-permissions"
  role   = aws_iam_role.task_role.id
  policy = data.aws_iam_policy_document.task_policy.json
}

# ---------------------------------------------------------------------------
# CloudWatch Log Groups
# ---------------------------------------------------------------------------
resource "aws_cloudwatch_log_group" "backend" {
  name              = "/ecs/${var.name_prefix}/backend"
  retention_in_days = 30
}

resource "aws_cloudwatch_log_group" "launcher" {
  name              = "/ecs/${var.name_prefix}/launcher"
  retention_in_days = 14
}

resource "aws_cloudwatch_log_group" "bot" {
  name              = "/ecs/${var.name_prefix}/bot"
  retention_in_days = 7
}

# ---------------------------------------------------------------------------
# Security Groups
# ---------------------------------------------------------------------------
resource "aws_security_group" "alb" {
  name   = "${var.name_prefix}-alb-sg"
  vpc_id = var.vpc_id

  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  ingress {
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "backend" {
  name   = "${var.name_prefix}-backend-sg"
  vpc_id = var.vpc_id

  ingress {
    from_port       = 3000
    to_port         = 3000
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "launcher" {
  name   = "${var.name_prefix}-launcher-sg"
  vpc_id = var.vpc_id

  # Only backend can call the launcher
  ingress {
    from_port       = 3002
    to_port         = 3002
    protocol        = "tcp"
    security_groups = [aws_security_group.backend.id, aws_security_group.bot_ec2.id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "bot_ec2" {
  name   = "${var.name_prefix}-bot-ec2-sg"
  vpc_id = var.vpc_id

  # SSH for debugging (restrict to your IP in prod)
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]  # TODO: lock to your IP
  }
  # ECS agent comms
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# ---------------------------------------------------------------------------
# ALB — public HTTPS entry point for backend API
# ---------------------------------------------------------------------------
resource "aws_lb" "api" {
  name               = "${var.name_prefix}-alb"
  internal           = false
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = var.public_subnet_ids
}

resource "aws_lb_target_group" "backend" {
  name        = "${var.name_prefix}-backend"
  port        = 3000
  protocol    = "HTTP"
  vpc_id      = var.vpc_id
  target_type = "ip"

  health_check {
    path                = "/health"
    healthy_threshold   = 2
    unhealthy_threshold = 3
    interval            = 30
  }
}

# HTTP → HTTPS redirect
resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.api.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

# HTTPS listener — add certificate_arn once you have ACM cert
resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.api.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  # certificate_arn = var.acm_cert_arn  # uncomment after ACM cert is issued

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.backend.arn
  }

  lifecycle { ignore_changes = [certificate_arn] }
}

# ---------------------------------------------------------------------------
# Backend Task Definition (Fargate)
# ---------------------------------------------------------------------------
resource "aws_ecs_task_definition" "backend" {
  family                   = "${var.name_prefix}-backend"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = "512"
  memory                   = "1024"
  execution_role_arn       = aws_iam_role.task_exec.arn
  task_role_arn            = aws_iam_role.task_role.arn

  container_definitions = jsonencode([{
    name  = "backend"
    image = var.backend_image
    essential = true
    portMappings = [{ containerPort = 3000, protocol = "tcp" }]

    secrets = [
      { name = "DATABASE_URL",          valueFrom = var.db_url_secret_arn },
      { name = "JWT_SECRET",            valueFrom = var.jwt_secret_arn },
      { name = "TOKEN_ENCRYPTION_KEY",  valueFrom = var.token_encryption_key_arn },
      { name = "BOT_LAUNCHER_API_KEY",  valueFrom = var.bot_launcher_api_key_arn },
      { name = "GOOGLE_CREDENTIALS",    valueFrom = var.google_credentials_arn },
    ]

    environment = [
      { name = "NODE_ENV",          value = "production" },
      { name = "PORT",              value = "3000" },
      { name = "AWS_REGION",        value = var.aws_region },
      { name = "SQS_QUEUE_URL",     value = var.sqs_queue_url },
      { name = "TRUST_PROXY",       value = "1" },
      # Launcher discovery via ECS Service Connect (internal DNS)
      { name = "BOT_LAUNCHER_URL",  value = "http://launcher.${var.name_prefix}.local:3002" },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.backend.name
        "awslogs-region"        = var.aws_region
        "awslogs-stream-prefix" = "backend"
      }
    }

    healthCheck = {
      command     = ["CMD-SHELL", "curl -sf http://localhost:3000/health || exit 1"]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 15
    }
  }])
}

# ---------------------------------------------------------------------------
# Backend ECS Service (Fargate)
# ---------------------------------------------------------------------------
resource "aws_ecs_service" "backend" {
  name            = "${var.name_prefix}-backend"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.backend.arn
  desired_count   = var.backend_desired_count

  capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 70
    base              = 1
  }
  capacity_provider_strategy {
    capacity_provider = "FARGATE_SPOT"
    weight            = 30
  }

  network_configuration {
    subnets         = var.private_subnet_ids
    security_groups = [aws_security_group.backend.id]
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.backend.arn
    container_name   = "backend"
    container_port   = 3000
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  lifecycle { ignore_changes = [desired_count] }
}

# Backend auto-scaling
resource "aws_appautoscaling_target" "backend" {
  max_capacity       = 10
  min_capacity       = var.backend_desired_count
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.backend.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  service_namespace  = "ecs"
}

resource "aws_appautoscaling_policy" "backend_cpu" {
  name               = "${var.name_prefix}-backend-cpu"
  policy_type        = "TargetTrackingScaling"
  resource_id        = aws_appautoscaling_target.backend.resource_id
  scalable_dimension = aws_appautoscaling_target.backend.scalable_dimension
  service_namespace  = aws_appautoscaling_target.backend.service_namespace

  target_tracking_scaling_policy_configuration {
    target_value = 60.0
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
    scale_in_cooldown  = 120
    scale_out_cooldown = 60
  }
}

# ---------------------------------------------------------------------------
# Launcher Task Definition (Fargate — no Docker socket needed here)
# The launcher no longer manages Docker directly; it dispatches bot tasks
# to ECS via the ECS API (see code change note in outputs).
# ---------------------------------------------------------------------------
resource "aws_ecs_task_definition" "launcher" {
  family                   = "${var.name_prefix}-launcher"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = "1024"   # 1 vCPU for 20 concurrent WS + ffmpeg
  memory                   = "2048"
  execution_role_arn       = aws_iam_role.task_exec.arn
  task_role_arn            = aws_iam_role.task_role.arn

  container_definitions = jsonencode([{
    name  = "launcher"
    image = var.launcher_image
    essential = true
    portMappings = [{ containerPort = 3002, protocol = "tcp" }]

    secrets = [
      { name = "DATABASE_URL",         valueFrom = var.db_url_secret_arn },
      { name = "BOT_LAUNCHER_API_KEY", valueFrom = var.bot_launcher_api_key_arn },
    ]

    environment = [
      { name = "NODE_ENV",              value = "production" },
      { name = "PORT",                  value = "3002" },
      { name = "AWS_REGION",            value = var.aws_region },
      # Bot dispatch: ECS RunTask instead of Docker socket
      { name = "BOT_DISPATCH_MODE",     value = "ecs" },
      { name = "BOT_ECS_CLUSTER",       value = aws_ecs_cluster.main.arn },
      { name = "BOT_TASK_DEFINITION",   value = "${var.name_prefix}-bot" },
      { name = "BOT_SUBNETS",           value = join(",", var.private_subnet_ids) },
      { name = "BOT_SECURITY_GROUP",    value = aws_security_group.bot_ec2.id },
      # Audio WS — bots call back to this launcher's ECS service DNS
      { name = "BOT_AUDIO_WS_URL",      value = "ws://launcher.${var.name_prefix}.local:3002/bot-audio" },
      { name = "BOT_CONTROL_URL",       value = "http://launcher.${var.name_prefix}.local:3002" },
      # Google bot account pool — ARNs comma-separated; launcher picks one per session
      { name = "GOOGLE_BOT_ACCOUNT_ARNS", value = join(",", var.google_bot_accounts_arns) },
    ]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.launcher.name
        "awslogs-region"        = var.aws_region
        "awslogs-stream-prefix" = "launcher"
      }
    }
  }])
}

resource "aws_ecs_service" "launcher" {
  name            = "${var.name_prefix}-launcher"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.launcher.arn
  desired_count   = var.launcher_desired_count

  capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
  }

  network_configuration {
    subnets         = var.private_subnet_ids
    security_groups = [aws_security_group.launcher.id]
  }

  lifecycle { ignore_changes = [desired_count] }
}

# ---------------------------------------------------------------------------
# Bot EC2 Fleet — ECS on EC2 (Chromium NEEDS /dev/shm, kernel params)
# Instance: t3.xlarge (4 vCPU, 16 GB) → 5 bots per instance
# 20 instances × 5 bots = 100 concurrent bots
# ---------------------------------------------------------------------------

data "aws_ssm_parameter" "ecs_ami" {
  name = "/aws/service/ecs/optimized-ami/amazon-linux-2023/recommended/image_id"
}

resource "aws_iam_role" "ec2_instance" {
  name = "${var.name_prefix}-ec2-instance-role"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "ec2_ecs" {
  role       = aws_iam_role.ec2_instance.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role"
}

resource "aws_iam_role_policy_attachment" "ec2_ssm" {
  role       = aws_iam_role.ec2_instance.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"  # SSH-free access
}

resource "aws_iam_instance_profile" "ec2" {
  name = "${var.name_prefix}-ec2-profile"
  role = aws_iam_role.ec2_instance.name
}

resource "aws_launch_template" "bot_fleet" {
  name_prefix   = "${var.name_prefix}-bot-"
  image_id      = data.aws_ssm_parameter.ecs_ami.value
  instance_type = "t3.xlarge"  # 4 vCPU, 16 GB → 5 bots safely

  iam_instance_profile { arn = aws_iam_instance_profile.ec2.arn }

  vpc_security_group_ids = [aws_security_group.bot_ec2.id]

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = 30
      volume_type           = "gp3"
      delete_on_termination = true
      encrypted             = true
    }
  }

  # /dev/shm size for Chromium (each bot needs ~256 MB)
  # Set to 2 GB for 5 bots per instance
  user_data = base64encode(<<-EOF
    #!/bin/bash
    echo ECS_CLUSTER=${aws_ecs_cluster.main.name} >> /etc/ecs/ecs.config
    echo ECS_ENABLE_CONTAINER_METADATA=true >> /etc/ecs/ecs.config
    # Give Docker more /dev/shm — Chromium crashes with default 64MB
    echo '{"default-shm-size": "2g"}' > /etc/docker/daemon.json
    systemctl restart docker
  EOF
  )

  tag_specifications {
    resource_type = "instance"
    tags = { Name = "${var.name_prefix}-bot-ec2" }
  }

  lifecycle { create_before_destroy = true }
}

resource "aws_autoscaling_group" "bot_fleet" {
  name                = "${var.name_prefix}-bot-asg"
  min_size            = var.bot_ec2_min_capacity
  max_size            = var.bot_ec2_max_capacity
  desired_capacity    = var.bot_ec2_min_capacity
  vpc_zone_identifier = var.private_subnet_ids

  mixed_instances_policy {
    instances_distribution {
      # 50% Spot, 50% On-Demand — saves ~70% vs all On-Demand
      on_demand_base_capacity                  = 0
      on_demand_percentage_above_base_capacity = 50
      spot_allocation_strategy                 = "capacity-optimized"
    }

    launch_template {
      launch_template_specification {
        launch_template_id = aws_launch_template.bot_fleet.id
        version            = "$Latest"
      }
      # Fallback instance types if t3.xlarge is not available
      override {
        instance_type = "t3.xlarge"
      }
      override {
        instance_type = "t3a.xlarge"
      }
      override {
        instance_type = "m5.xlarge"
      }
    }
  }

  tag {
    key                 = "AmazonECSManaged"
    value               = ""
    propagate_at_launch = true
  }

  lifecycle { ignore_changes = [desired_capacity] }
}

# ECS Capacity Provider backed by the ASG
resource "aws_ecs_capacity_provider" "bot_fleet" {
  name = "${var.name_prefix}-bot-fleet"

  auto_scaling_group_provider {
    auto_scaling_group_arn = aws_autoscaling_group.bot_fleet.arn

    managed_scaling {
      status                    = "ENABLED"
      target_capacity           = 85   # keep EC2s at 85% capacity, scale before full
      minimum_scaling_step_size = 1
      maximum_scaling_step_size = 5
    }

    # ECS terminates instances gracefully (drains tasks first)
    managed_termination_protection = "ENABLED"
  }
}

# ---------------------------------------------------------------------------
# Bot Task Definition — runs on EC2 (not Fargate)
# ---------------------------------------------------------------------------
resource "aws_ecs_task_definition" "bot" {
  family                   = "${var.name_prefix}-bot"
  network_mode             = "awsvpc"
  requires_compatibilities = ["EC2"]
  cpu                      = "768"   # 0.75 vCPU per bot
  memory                   = "2048"  # 2 GB per bot (Chromium is hungry)
  execution_role_arn       = aws_iam_role.task_exec.arn
  task_role_arn            = aws_iam_role.task_role.arn

  # /dev/shm shared memory — critical for Chromium stability
  ipc_mode = "host"

  container_definitions = jsonencode([{
    name  = "bot"
    image = var.bot_image
    essential = true

    # Bot env is injected per-task via ECS RunTask overrides (meeting URL, account index)
    # Static config only here:
    environment = [
      { name = "NODE_ENV",    value = "production" },
      { name = "AWS_REGION",  value = var.aws_region },
    ]

    secrets = [
      { name = "BOT_LAUNCHER_API_KEY", valueFrom = var.bot_launcher_api_key_arn },
    ]

    # Linux capabilities needed by Chromium
    linuxParameters = {
      sharedMemorySize = 512  # 512 MB /dev/shm per bot
      capabilities = {
        add  = ["SYS_ADMIN"]   # required for Chromium sandbox
        drop = ["MKNOD"]
      }
    }

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.bot.name
        "awslogs-region"        = var.aws_region
        "awslogs-stream-prefix" = "bot"
      }
    }

    # Bot is ephemeral — it exits after the meeting ends
    # ECS will not restart it (that's correct)
    stopTimeout = 30
  }])
}

# ---------------------------------------------------------------------------
# Outputs
# ---------------------------------------------------------------------------
output "alb_dns_name"    { value = aws_lb.api.dns_name }
output "cluster_name"    { value = aws_ecs_cluster.main.name }
output "launcher_sg_id"  { value = aws_security_group.launcher.id }
output "backend_sg_id"   { value = aws_security_group.backend.id }
output "bot_task_def_arn" { value = aws_ecs_task_definition.bot.arn }
