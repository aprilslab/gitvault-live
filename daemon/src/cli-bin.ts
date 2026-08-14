/**
 * `gitvault-live` CLI 실행 파일 진입점.
 * 실제 로직은 `cli.ts` 에 있다 — 이 파일은 그걸 실행만 한다.
 * 별도 파일로 둔 이유: `cli.ts` 는 `parseArgs`/`run` 을 순수 모듈로 테스트에서 import 하는데,
 * 여기 있던 `require.main === module` 가드를 `cli.ts` 안에 두면 esbuild 가 테스트 파일과
 * 한 번들로 평탄화할 때 이 파일이 "메인 모듈"이 되어버려 테스트 도중 process.exit 이 실행돼버린다.
 */
import { run } from './cli';

process.exit(run(process.argv.slice(2), { cwd: process.cwd(), out: (s) => console.log(s) }));
