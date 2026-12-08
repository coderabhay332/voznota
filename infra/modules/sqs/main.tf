variable "name_prefix" {}

resource "aws_sqs_queue" "transcription_dlq" {
  name                      = "${var.name_prefix}-transcription-dlq"
  message_retention_seconds = 1209600  # 14 days
}

resource "aws_sqs_queue" "transcription" {
  name                       = "${var.name_prefix}-transcription"
  visibility_timeout_seconds = 300  # 5 min — enough for a Transcribe job
  message_retention_seconds  = 86400
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.transcription_dlq.arn
    maxReceiveCount     = 3
  })
}

output "queue_url" { value = aws_sqs_queue.transcription.url }
output "queue_arn" { value = aws_sqs_queue.transcription.arn }
