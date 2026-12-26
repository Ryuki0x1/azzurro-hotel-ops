FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
# npm start uses tsx from devDependencies.
RUN npm ci --include=dev && mkdir -p data runs && chown node:node data runs
COPY tsconfig.json ./
COPY src/ ./src/
COPY public/ ./public/
USER node
EXPOSE 4310
CMD ["npm", "start"]
