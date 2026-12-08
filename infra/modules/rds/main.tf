variable "name_prefix" {}
variable "vpc_id" {}
variable "private_subnet_ids" { type = list(string) }
variable "allowed_sg_ids" { type = list(string) }
variable "db_password_secret_arn" {}

resource "aws_db_subnet_group" "main" {
  name       = "${var.name_prefix}-db-subnet"
  subnet_ids = var.private_subnet_ids
}

resource "aws_security_group" "rds" {
  name   = "${var.name_prefix}-rds-sg"
  vpc_id = var.vpc_id

  dynamic "ingress" {
    for_each = var.allowed_sg_ids
    content {
      from_port       = 5432
      to_port         = 5432
      protocol        = "tcp"
      security_groups = [ingress.value]
    }
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

data "aws_secretsmanager_secret_version" "db_password" {
  secret_id = var.db_password_secret_arn
}

resource "aws_db_instance" "main" {
  identifier              = "${var.name_prefix}-postgres"
  engine                  = "postgres"
  engine_version          = "15"
  instance_class          = "db.t3.medium"
  allocated_storage       = 20
  max_allocated_storage   = 100   # auto-scaling up to 100 GB
  storage_encrypted       = true
  db_name                 = "voznota"
  username                = "voznota"
  password                = data.aws_secretsmanager_secret_version.db_password.secret_string
  db_subnet_group_name    = aws_db_subnet_group.main.name
  vpc_security_group_ids  = [aws_security_group.rds.id]
  skip_final_snapshot     = false
  final_snapshot_identifier = "${var.name_prefix}-final-snapshot"
  backup_retention_period = 7
  deletion_protection     = true
  multi_az                = true  # failover replica
  tags = { Name = "${var.name_prefix}-postgres" }
}

output "db_endpoint" { value = aws_db_instance.main.endpoint }
output "rds_sg_id"   { value = aws_security_group.rds.id }
