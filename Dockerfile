FROM node:26 as build

COPY . .

RUN npm ci \
    && npm run build

FROM nginx:alpine

COPY --from=build dist /usr/share/nginx/html