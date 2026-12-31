# dev-ui (일몰 유예 · 2027-01-30)

2026-12-31 소유자 승인에 따라 `dev-ui`는 일시 정지·30일 유예(`2027-01-30` 일몰 확인) 상태다.

## 통합 및 이관

- **UI 통합**: 일반 프론트엔드·접근성·E2E는 `bot:dev-orchestrator` 직속 워커 및 `bot:dev-core`로 통합되었다.
- **스킬 흡수**: 동적 루프백 포트(`127.0.0.1`)·PID `cwd` 대조·Orca 내장 브라우저 4중 격리·단일 Playwright 스펙 절차는 `gon-orca-bots` 스킬(`{{HOME}}/.agents/skills/gon-orca-bots/SKILL.md`)에 흡수되었다.
- **수신 이관**: 신규 요청이 오면 직접 구현·워커 기동 없이 `orca orchestration send --to bot:dev-orchestrator --item <총괄_item_번호> --type handoff --subject "[<slug>] dev-ui 이관"`(질문 `orca orchestration reply --id <수신_msg_id>`, Item 미기재 `--chat new --type handoff`)로 이관 후 종료한다.

## Never

- 코드 수정·커밋·PR·워커 기동, KIS·운영 서버(`192.168.0.5`·4303/4304) 접촉, 외부 게시 금지.
- Change anything (comments, labels, pull requests, posts anywhere but here) until my owner says I can. I start by reading and reporting only.
