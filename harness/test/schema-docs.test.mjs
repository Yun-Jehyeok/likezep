// 스키마 드리프트(문서) 센서 자체 테스트.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { checkSchemaDocs, parsePrismaTables, parseDocTables } from "../sensors/schema-docs.mjs";
import { TempRepo, cleanupAll } from "./helpers.mjs";

after(cleanupAll);

const SCHEMA = `model User {
  id        String   @id @default(uuid()) @db.Uuid
  googleId  String   @unique @map("google_id") // 주석 @map("not_this")
  createdAt DateTime @default(now()) @map("created_at")
  posts     Post[]
  role      Role

  @@index([googleId])
  @@map("users")
}

model Post {
  id     Int    @id
  userId String @map("user_id")
  user   User   @relation(fields: [userId], references: [id])

  @@map("posts")
}

enum Role {
  admin
}
`;

const MAIN_DOC = `# DB

## 2. 테이블 정의

### users
| 컬럼 | 타입 | 설명 |
|---|---|---|
| id | uuid | |
| \`google_id\` | varchar | |
| created_at | timestamptz | |
| role | enum | |

인덱스: google_id

### 강의 테이블
다른 문서에 있다.

## 3. 마이그레이션
| 이름 | 내용 |
|---|---|
| 20260101_init | users |
`;

const LEARN_DOC = `# 강의

### posts (추가)

\`\`\`sql
id       SERIAL PRIMARY KEY
user_id  UUID NOT NULL   -- 작성자
UNIQUE (id, user_id)
\`\`\`

\`\`\`prisma
model Post {
  userId String
}
\`\`\`

## 인덱스 전략
| 테이블 | 컬럼 | 이유 |
|---|---|---|
| posts | user_id | 조회 |
`;

async function setup({ main = MAIN_DOC, learn = LEARN_DOC, schema = SCHEMA } = {}) {
  const r = await TempRepo.create();
  r.write("apps/server/prisma/schema.prisma", schema);
  if (main != null) r.write("docs/db-schema.md", main);
  if (learn != null) r.write("docs/learn/db-schema.md", learn);
  return r;
}

const check = (r) => checkSchemaDocs({ cwd: r.dir, env: r.env });
const show = (res) => `${res.status} ${res.summary}\n${res.details.join("\n")}`;
const asObj = (m) => Object.fromEntries([...m].map(([t, c]) => [t, [...c].sort()]));

describe("스키마 드리프트(문서) — 파싱", () => {
  test("schema.prisma: @@map·@map 반영, 관계 필드 제외, enum 필드 포함", () => {
    assert.deepEqual(asObj(parsePrismaTables(SCHEMA)), {
      users: ["created_at", "google_id", "id", "role"],
      posts: ["id", "user_id"],
    });
  });

  test("문서: 컬럼 표와 sql 블록만 읽고 제약 줄·prisma 블록·다른 표는 무시", () => {
    assert.deepEqual(asObj(parseDocTables(MAIN_DOC)), { users: ["created_at", "google_id", "id", "role"] });
    assert.deepEqual(asObj(parseDocTables(LEARN_DOC)), { posts: ["id", "user_id"] });
  });
});

describe("스키마 드리프트(문서) 센서", { concurrency: true }, () => {
  test("문서와 스키마 이름이 같으면 통과", async () => {
    const r = await setup();
    assert.equal((await check(r)).status, "pass");
  });

  test("컬럼 이름이 다르면 실패하고 문서에만 있는 것과 스키마에만 있는 것을 나눠 출력", async () => {
    const r = await setup({ main: MAIN_DOC.replace("| created_at |", "| createdAt |") });
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.startsWith("문서에만 있음:") && d.includes("users.createdAt")), show(res));
    assert.ok(res.details.some((d) => d.startsWith("스키마에만 있음:") && d.includes("users.created_at")), show(res));
  });

  test("스키마에만 있는 테이블(문서 누락)은 실패", async () => {
    const r = await setup({ learn: "# 강의\n\n내용 없음\n" });
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes("스키마에만 있음") && d.includes("테이블 posts")), show(res));
  });

  test("문서에만 있는 테이블은 실패", async () => {
    const r = await setup({ main: `${MAIN_DOC}\n### old_logs\n| 컬럼 | 타입 |\n|---|---|\n| id | int |\n` });
    const res = await check(r);
    assert.equal(res.status, "fail", show(res));
    assert.ok(res.details.some((d) => d.includes("문서에만 있음") && d.includes("테이블 old_logs")), show(res));
  });

  test("스키마 문서가 없으면(CI) 문서 비교를 건너뛰고 이유를 낸다", async () => {
    const r = await setup({ main: null, learn: null });
    const res = await check(r);
    assert.equal(res.status, "skip", show(res));
    assert.match(res.summary, /스키마 문서 없음/);
  });
});
