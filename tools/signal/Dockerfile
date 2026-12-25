FROM node:26-alpine

WORKDIR /usr/app

COPY index.mjs .

RUN npm install ws>=8.23.4

EXPOSE 8790

CMD ["node", "index.mjs"]