"""本機開發用靜態伺服器：和 python -m http.server 相同，但關閉快取，改完 JS 重新整理就會生效。

用法：python tools/devserver.py [port]   （預設 5500，從專案根目錄執行）
"""
import http.server
import sys


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript"}

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5500
    print(f"聚點開發伺服器：http://localhost:{port}/")
    http.server.ThreadingHTTPServer(("", port), NoCacheHandler).serve_forever()
