import { z } from "zod";

const DEV_JWT_SECRET = "dev-secret-change-in-production";
const DEV_MONITOR_PASSWORD = "changeme";
/** .env.example에 적힌 예시 값. 그대로 복사해 쓰면 누구나 아는 값이 된다 */
const EXAMPLE_JWT_SECRET = "change-me-to-a-long-random-secret";
const MIN_JWT_SECRET_LENGTH = 32;

const schema = z.object({
  PORT: z.coerce.number().default(2567),
  DATABASE_URL: z.string().optional(),
  JWT_SECRET: z.string().default(DEV_JWT_SECRET),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  ADMIN_EMAIL: z.string().optional(),
  TURN_SECRET: z.string().optional(),
  TURN_HOST: z.string().optional(),
  TURN_PORT: z.coerce.number().default(3478),
  TURN_TTL: z.coerce.number().default(86400),
  MEDIASOUP_ANNOUNCED_IP: z.string().optional(),
  // "production"이면 아래 productionProblems()를 통과해야 서버가 뜬다.
  // 운영에서는 ecosystem.config.cjs와 .env 양쪽에 적는다 (.env를 못 읽어도 검사가 돌게).
  NODE_ENV: z.string().default("development"),
  SENTRY_DSN: z.string().optional(),
  SENTRY_RELEASE: z.string().optional(),
  // Sentry environment tag. NODE_ENV와 분리 — 스테이징도 NODE_ENV=production으로 돌기 때문.
  // 미설정 시 NODE_ENV로 fallback.
  SENTRY_ENVIRONMENT: z.string().optional(),
  E2E_ENABLED: z.string().optional().transform((v) => v === "true"),
  MONITOR_PASSWORD: z.string().default(DEV_MONITOR_PASSWORD),
  // 콤마 구분 허용 origin 목록. "*"이면 전체 허용 (현행 동작 유지).
  // 프로덕션 예: "https://like-zep.shop,https://www.like-zep.shop"
  CORS_ORIGINS: z.string().default("*"),
  // 강의 영상/자료 S3 버킷. 없으면 영상·자료 URL API만 503이고 나머지는 동작한다.
  S3_VIDEOS_BUCKET: z.string().optional(),
  // 영상 버킷 리전
  AWS_VIDEOS_REGION: z.string().default("ap-northeast-2"),
  // 영상 버킷에 CloudFront CDN이 붙어있으면 해당 base URL (썸네일 정적 URL에 사용).
  // 미설정이면 썸네일도 presigned URL로 fallback.
  VIDEOS_CDN_URL: z.string().optional(),
});

export type Config = z.infer<typeof schema>;

const REQUIRED_IN_PRODUCTION = [
  "DATABASE_URL",
  "JWT_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "TURN_SECRET",
  "TURN_HOST",
  "MEDIASOUP_ANNOUNCED_IP",
  "MONITOR_PASSWORD",
  "CORS_ORIGINS",
  "S3_VIDEOS_BUCKET",
] as const;

/** 운영에서 쓰면 안 되는 설정. 로그에 남으므로 값은 넣지 않고 키 이름과 이유만 적는다 */
function productionProblems(env: NodeJS.ProcessEnv, parsed: Config): string[] {
  const missing = REQUIRED_IN_PRODUCTION.filter((key) => !env[key]?.trim());
  const problems = missing.map((key) => `${key}: 값이 없음`);
  const check = (key: (typeof REQUIRED_IN_PRODUCTION)[number], bad: boolean, reason: string) => {
    if (bad && !missing.includes(key)) problems.push(`${key}: ${reason}`);
  };
  check("JWT_SECRET", [DEV_JWT_SECRET, EXAMPLE_JWT_SECRET].includes(parsed.JWT_SECRET), "개발용 값");
  check("JWT_SECRET", parsed.JWT_SECRET.length < MIN_JWT_SECRET_LENGTH, `${MIN_JWT_SECRET_LENGTH}자보다 짧음`);
  check("MONITOR_PASSWORD", parsed.MONITOR_PASSWORD === DEV_MONITOR_PASSWORD, "개발용 값");
  check("CORS_ORIGINS", parsed.CORS_ORIGINS.split(",").some((s) => s.trim() === "*"), "전체 허용(*)");
  if (parsed.E2E_ENABLED) problems.push("E2E_ENABLED: 운영에서는 켤 수 없음");
  return problems;
}

/** 환경변수를 읽고 검사한다. 문제가 있으면 키 이름만 담은 예외를 던진다 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const result = schema.safeParse(env);
  const problems = result.success
    ? result.data.NODE_ENV === "production" ? productionProblems(env, result.data) : []
    : result.error.issues.map((issue) => `${issue.path.join(".")}: 형식이 잘못됨`);
  if (!result.success || problems.length > 0) {
    throw new Error(`환경변수 확인 필요\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
  return result.data;
}

function loadConfigOrExit(): Config {
  try {
    return loadConfig(process.env);
  } catch (e) {
    console.error(`[config] 서버를 시작하지 않습니다. ${(e as Error).message}`);
    process.exit(1);
  }
}

export const config = loadConfigOrExit();
