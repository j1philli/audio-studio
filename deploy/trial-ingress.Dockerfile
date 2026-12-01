FROM cloudflare/cloudflared:2026.10.2
CMD ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", "http://192.168.1.88:43180"]
