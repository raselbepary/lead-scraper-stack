FROM node:22-alpine
WORKDIR /app
COPY server.js owner.js ./
# owner.js is inserted into server.js at the //__OWNER__ marker (no npm dependencies)
RUN node -e "const fs=require('fs');const o=fs.readFileSync('owner.js','utf8');fs.writeFileSync('app.js',fs.readFileSync('server.js','utf8').replace('//__OWNER__',()=>o))" \
 && node --check app.js
ENV DATA_DIR=/data
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --retries=5 CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "/app/app.js"]
