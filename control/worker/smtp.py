#!/usr/bin/env python3
"""Send a pilot notice with verified TLS. Pass SMTP credentials on stdin."""

from email.message import EmailMessage
from email.policy import SMTP
import json
import smtplib
import ssl
import sys


def send(options):
    mail = EmailMessage(policy=SMTP)
    mail["From"] = options["from"]
    mail["To"] = options["to"]
    mail["Subject"] = options["subject"]
    sender_domain = options["from"].rsplit("@", 1)[1]
    mail["Message-ID"] = f"<tabehodai-pilot-{options['id']}@{sender_domain}>"
    mail.set_content(options["text"])

    context = ssl.create_default_context()
    host = options["host"]
    port = options["port"]
    if options["tlsMode"] == "implicit":
        client = smtplib.SMTP_SSL(host, port, timeout=10, context=context)
    elif options["tlsMode"] == "starttls":
        client = smtplib.SMTP(host, port, timeout=10)
    else:
        raise ValueError("invalid SMTP TLS mode")

    try:
        if options["tlsMode"] == "starttls":
            client.starttls(context=context)
        if options.get("username"):
            client.login(options["username"], options["password"])
        refused = client.send_message(mail, from_addr=options["from"], to_addrs=[options["to"]])
        if refused:
            raise smtplib.SMTPException("SMTP recipient was refused")
    finally:
        # DATA acceptance is the delivery receipt. Closing the socket need not round-trip.
        client.close()


def main():
    try:
        send(json.load(sys.stdin))
    except (ValueError, KeyError, OSError, smtplib.SMTPException):
        print("pilot SMTP submission was not confirmed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
