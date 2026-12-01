FROM cloudflare/cloudflared:2026.10.2
COPY <<'CONFIG' /etc/cloudflared/config.yml
tunnel: ef95e78f-ac8b-40a1-a178-3830216472e9
ingress:
  - hostname: audio.j1philli.gg
    service: http://192.168.1.88:43180
  - service: http_status:404
CONFIG
CMD ["tunnel", "--config", "/etc/cloudflared/config.yml", "--no-autoupdate", "--protocol", "http2", "run", "ef95e78f-ac8b-40a1-a178-3830216472e9"]
