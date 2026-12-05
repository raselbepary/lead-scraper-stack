FROM nginx:1.27-alpine
RUN apk add --no-cache openssl
COPY index.html api.html /usr/share/nginx/html/
# nginx fills ${ADMIN_TOKEN}, ${MAPS_API_KEY}, ${REACHER_SECRET} from the environment at start
COPY default.conf.template /etc/nginx/templates/default.conf.template
COPY 40-lead-setup.sh /docker-entrypoint.d/40-lead-setup.sh
RUN chmod +x /docker-entrypoint.d/40-lead-setup.sh
HEALTHCHECK --interval=15s --timeout=5s --retries=5 CMD wget -qO- http://127.0.0.1/healthz || exit 1
