"""Standalone HTTP server for Postmark Inbound webhooks."""
from __future__ import annotations

import base64
import hmac
import json
import logging
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

if __package__ in (None, ''):
    # Support running directly as `python3 .../rebattery_mail/inbound_server.py`.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from rebattery_mail.core import connection
from rebattery_mail.ingest import ingest_postmark_inbound

logger = logging.getLogger(__name__)


def _extract_basic_password(auth_header: str | None) -> str | None:
    if not auth_header:
        return None
    parts = auth_header.strip().split(' ', 1)
    if len(parts) != 2 or parts[0].lower() != 'basic':
        return None
    try:
        decoded = base64.b64decode(parts[1].strip()).decode('utf-8')
    except Exception:
        return None
    if ':' not in decoded:
        return None
    _, password = decoded.split(':', 1)
    return password


def verify_postmark_token(path: str, headers) -> bool:
    expected = os.environ.get('POSTMARK_INBOUND_TOKEN', '').strip()
    if not expected:
        return True
    parsed = urlparse(path)
    query_tokens = parse_qs(parsed.query).get('token') or []
    candidates = [
        *(t.strip() for t in query_tokens if t),
        (headers.get('X-Postmark-Webhook-Token') or '').strip(),
        (_extract_basic_password(headers.get('Authorization')) or '').strip(),
    ]
    return any(candidate and hmac.compare_digest(candidate, expected) for candidate in candidates)


class InboundWebhookHandler(BaseHTTPRequestHandler):
    server_version = 'rebattery-mail-inbound/1.0'

    def _send_json(self, status: int, body: dict) -> None:
        encoded = json.dumps(body, default=str).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == '/health':
            self._send_json(200, {'ok': True})
            return
        self._send_json(404, {'error': 'not_found'})

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path != '/mail/postmark-inbound':
            self._send_json(404, {'error': 'not_found'})
            return

        if not verify_postmark_token(self.path, self.headers):
            self._send_json(401, {'error': 'unauthorized'})
            return

        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            self._send_json(400, {'error': 'invalid_content_length'})
            return

        raw_body = self.rfile.read(length) if length > 0 else b''
        try:
            payload = json.loads(raw_body.decode('utf-8'))
        except Exception:
            self._send_json(400, {'error': 'invalid_json'})
            return

        if not isinstance(payload, dict):
            self._send_json(400, {'error': 'invalid_payload'})
            return

        db = None
        try:
            db = connection()
            result = ingest_postmark_inbound(db, payload, apply=True)
            db.commit()
            self._send_json(200, result)
        except Exception as exc:
            if db is not None:
                try:
                    db.rollback()
                except Exception:
                    pass
            logger.exception('Postmark inbound ingestion failed: %s', exc)
            self._send_json(500, {'error': 'ingestion_failed'})
        finally:
            if db is not None:
                try:
                    db.close()
                except Exception:
                    pass

    def log_message(self, format: str, *args) -> None:
        logger.info('%s - %s', self.address_string(), format % args)


def make_server(host: str = '127.0.0.1', port: int | None = None) -> ThreadingHTTPServer:
    if port is None:
        port = int(os.environ.get('REBATTERY_MAIL_INBOUND_PORT', '4102'))
    return ThreadingHTTPServer((host, port), InboundWebhookHandler)


def main() -> None:
    logging.basicConfig(
        level=os.environ.get('LOG_LEVEL', 'INFO').upper(),
        format='%(asctime)s %(levelname)s %(name)s: %(message)s',
    )
    host = os.environ.get('REBATTERY_MAIL_INBOUND_HOST', '127.0.0.1')
    port = int(os.environ.get('REBATTERY_MAIL_INBOUND_PORT', '4102'))
    server = make_server(host=host, port=port)
    logger.info('Listening for Postmark inbound webhooks on http://%s:%d', host, port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
