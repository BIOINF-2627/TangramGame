FROM nginx:1.30-alpine3.24

COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY Code/ /usr/share/nginx/html/

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD ["wget", "-q", "--spider", "http://127.0.0.1/"]
