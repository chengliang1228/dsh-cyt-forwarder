# 辰运通国际物流 · 云端后端镜像
# 纯 Node（express + ws + jsonwebtoken），零原生依赖， alpine 镜像足够
FROM node:22-alpine

WORKDIR /app

# 先拷依赖清单，利用 Docker 层缓存（改代码不会重装依赖）
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# 拷全部源码：白名单制曾多次因漏拷 server.js 末尾注入的 routes-*.js 导致容器启动即崩（P1-5），
# 故改为 COPY . . + .dockerignore 排除运行无关项（data/tests/attachs/日志/.env/.jwtsecret/node_modules）。
# 新增任何后端文件自动进镜像，不再需要同步维护白名单。
COPY . .

# 运行时由宿主机卷挂载到 /data，DATA_FILE 指向它，实现数据持久化
ENV PORT=3001
ENV NODE_ENV=production
ENV DATA_FILE=/data/data.json
# 附件必须写进持久化卷，否则容器重建后上传的图片/单据全部丢失。
ENV ATTACH_DIR=/data/attachments
# JWT_SECRET / QUOTE_SIGN_SECRET / PROMISE_SIGN_SECRET 必须由编排层（docker secret / 环境变量）注入，切忌写死。
# 未注入时 server.js 会自动生成随机密钥并持久化到 .jwtsecret——容器重建会轮换密钥，导致旧 token 全失效。

EXPOSE 3001

CMD ["node", "server.js"]
