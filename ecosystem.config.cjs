// pm2 ecosystem file — EC2 배포용
// 환경변수는 apps/server/.env에서 읽는다. 이 파일을 바꾸면 pm2 restart만으로는 반영되지 않는다:
//   pm2 delete likezep-server && pm2 start ecosystem.config.cjs && pm2 save
module.exports = {
  apps: [
    {
      name: "likezep-server",
      script: "apps/server/dist/index.js",
      interpreter_args: "--env-file=/home/ubuntu/likezep/apps/server/.env",
      cwd: "/home/ubuntu/likezep",
      // 서버의 운영 설정 검사(config.ts)를 켠다. .env를 못 읽어도 개발용 기본값으로 뜨지 않게 여기에도 적는다
      env: { NODE_ENV: "production" },
    },
  ],
};
