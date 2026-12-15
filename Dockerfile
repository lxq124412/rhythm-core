FROM node:20-alpine

# 云端部署：常驻 NCM 破解换链（VIP/版权歌完整版），Render 把 PORT 注入为 10000
ENV NODE_ENV=production \
    PORT=10000

WORKDIR /app

COPY index.html server.js package.json manifest.webmanifest sw.js ./
COPY js ./js
COPY icons ./icons

# NCM 换链服务（server.js 会自动拉起 node_modules/NeteaseCloudMusicApi/app.js）
RUN npm install --omit=dev

EXPOSE 10000
CMD ["node", "server.js"]
