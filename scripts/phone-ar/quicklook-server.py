#!/usr/bin/env python3
"""One short-lived local-network test page containing the two owned USDZ samples."""
import argparse
import html
import ipaddress
import secrets
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--bind', required=True, type=ipaddress.IPv4Address)
parser.add_argument('--port', default=8138, type=int)
parser.add_argument('--seconds', default=600, type=int)
args = parser.parse_args()
if not args.bind.is_private or args.bind.is_loopback or args.bind.is_link_local:
    parser.error('bind must be a private IPv4 LAN interface')
if not 30 <= args.seconds <= 900:
    parser.error('duration must be 30–900 seconds')

assets = Path(__file__).resolve().parent / 'Assets'
secret = secrets.token_urlsafe(12)
prefix = '/' + secret + '/'
files = {prefix + name + '_ar.usdz': (assets / (name + '_ar.usdz')).read_bytes() for name in ('original', 'accepted')}
icon = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2248%22 height=%2248%22 viewBox=%220 0 48 48%22%3E%3Crect width=%2248%22 height=%2248%22 fill=%22%23111418%22 rx=%228%22/%3E%3Cpath stroke=%22%237FB8FF%22 stroke-width=%223%22 fill=%22none%22 d=%22M24 8 40 16v16L24 40 8 32V16L24 8ZM8 16l16 8 16-8M24 24v16%22/%3E%3C/svg%3E'
page = '''<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Creator plant AR</title><style>body{font:18px system-ui;background:#111418;color:#f3f7fa;padding:24px}a{display:block;padding:14px;border:1px solid #7fb8ff;border-radius:12px;width:fit-content}img{display:block}section{padding-bottom:24px}</style><h1>Maple AR comparison</h1><p>Open in Safari. Tap a cube to open Apple AR Quick Look. Place on a textured floor with enough room to see the full-size model. Compare the same location and lighting.</p>'''
for variant in ('original', 'accepted'):
    page += f'<section><h2>{html.escape(variant.title())}</h2><a rel="ar" href="{prefix}{variant}_ar.usdz"><img src="{icon}" alt="Open {variant} in AR"></a></section>'
page += '</html>'
page = page.encode()

class Handler(BaseHTTPRequestHandler):
    def do_HEAD(self):
        self.serve(False)

    def do_GET(self):
        self.serve(True)

    def serve(self, body):
        # No directory access, path normalization, arbitrary files, or writes.
        if self.path == prefix:
            data, content_type = page, 'text/html; charset=utf-8'
        elif self.path in files:
            data, content_type = files[self.path], 'model/vnd.usdz+zip'
        else:
            self.send_error(404)
            return
        requested_range = self.headers.get('Range')
        start, end = 0, len(data) - 1
        if requested_range:
            try:
                unit, bounds = requested_range.split('=', 1)
                left, right = bounds.split('-', 1)
                if unit != 'bytes' or ',' in bounds:
                    raise ValueError
                if left:
                    start = int(left)
                    end = min(int(right), end) if right else end
                elif right:
                    start = max(0, len(data) - int(right))
                else:
                    raise ValueError
                if not 0 <= start <= end < len(data):
                    raise ValueError
            except ValueError:
                self.send_response(416)
                self.send_header('Content-Range', f'bytes */{len(data)}')
                self.end_headers()
                return
        self.send_response(206 if requested_range else 200)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(end - start + 1))
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Cache-Control', 'no-store')
        if requested_range:
            self.send_header('Content-Range', f'bytes {start}-{end}/{len(data)}')
        self.end_headers()
        if body:
            try:
                self.wfile.write(data[start:end+1])
            except (ConnectionResetError, BrokenPipeError):
                pass

    def log_message(self, _format, *_args):
        # Do not retain the phone's network address in receipts.
        print(f'Quick Look request path: {self.path}', flush=True)

server = ThreadingHTTPServer((str(args.bind), args.port), Handler)
server.daemon_threads = True
server.timeout = 1.0
print(f'http://{args.bind}:{args.port}{prefix}', flush=True)
end_time = time.monotonic() + args.seconds
try:
    while time.monotonic() < end_time:
        server.handle_request()
finally:
    server.server_close()
