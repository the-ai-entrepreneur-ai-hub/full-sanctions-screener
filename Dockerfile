FROM apify/actor-node:22

COPY package*.json ./
RUN npm install --omit=dev --prefer-offline

COPY . ./
