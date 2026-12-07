FROM nginx:1.28-alpine
WORKDIR /srv/landing
COPY public/ ./public/
COPY nginx.conf ./nginx.conf
# The standalone config binds loopback for local checks; Dokploy's proxy
# reaches the container over its private network instead.
RUN sed -i 's/listen 127\.0\.0\.1:4180;/listen 4180;/' nginx.conf \
    && nginx -e /dev/null -t -p /srv/landing/ -c nginx.conf
EXPOSE 4180/tcp
CMD ["nginx", "-e", "/dev/null", "-p", "/srv/landing/", "-c", "nginx.conf", "-g", "daemon off;"]
