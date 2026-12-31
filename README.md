<p align="center">
  <img src="docs/logo.svg" alt="AI 개발 워크플로 로고" width="160">
</p>

# AI 개발 워크플로

[![최신 정식 버전](https://img.shields.io/github/v/release/han41858/ai-dev-workflows?display_name=tag)](https://github.com/han41858/ai-dev-workflows/releases) [![CI](https://github.com/han41858/ai-dev-workflows/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/han41858/ai-dev-workflows/actions/workflows/ci.yml)

GitHub 이슈 승인부터 개발, 격리 검사, 독립 리뷰, 필수 CI, 머지와 이슈 종료까지 처리하는 공통 GitHub Action입니다. 프로젝트는 자신의 검증 명령과 권한을 지정하고 검증된 엔진 커밋의 전체 SHA를 고정합니다. [공통 자동 개발 지침](https://github.com/han41858/ai-native/blob/main/docs/ai-automation.md)

- **개발과 검증** — 쓰기 권한자의 `ai:develop`으로 시작합니다. 후보를 네트워크와 자격 증명이 차단된 Docker에서 검사하고, 작성에 참여하지 않은 모델이 독립 리뷰합니다.
- **보완과 머지** — 정해진 한도에서 검사 실패와 차단 지적을 보완합니다. 자동 머지는 대상 브랜치별로 직렬화합니다. 사람의 머지 판단이 필요하면 개발 승인 전에 `ai:manual-merge`를 붙입니다.
- **후속 작업** — 개발·CI·프리뷰 완료와 머지 등 이벤트를 받아 최신 후보와 승인 조건을 대조합니다. 선행 작업과 순차 하위 이슈의 완료 근거를 확인하며, 머지된 이슈의 종료까지 추적합니다.

## 동작

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/flow-dark.svg">
    <img src="docs/flow-light.svg" alt="개발 라벨 부여에서 개발 Job, 완료 Job, 후속 Job을 거쳐 이슈 완료 종료까지의 동작 순서도. 정해진 실패 신호와 남은 예산에 따라 최대 한 번 상위 모델로 전환해 기존 후보를 보완하거나 원본에서 재개발하고, 한도를 소진하면 사람 확인으로 멈춤" width="760">
  </picture>
</p>

## 모델 프로필

| 프로필              | 최초 개발 | 독립 리뷰   | 전략                                                |
| ------------------- | --------- | ----------- | --------------------------------------------------- |
| `adaptive` (기본값) | Sol       | Terra       | 정해진 실패 신호와 남은 예산에 따라 최대 한 번 상향 |
| `fast`              | Sol       | Terra       | 기본 단계별 모델을 고정                             |
| `balanced`          | Terra     | Sol         | 개발과 독립 리뷰에 서로 다른 고정 모델 사용         |
| `quality`           | Terra     | Sol + Astra | 병렬 독립 리뷰에서 두 모델 모두 승인                |

신규 승인에는 OpenAI 키가 필요합니다. 단계별 모델 ID와 예산, 기존 실행의 복구 조건은 [모델 프로필](docs/configuration.md#모델-프로필)을 참고하세요.

## 시작하기

1. 소비 저장소에 [필수 CI, 보호 규칙, 전용 환경과 라벨](docs/adoption.md)을 준비하고 `.github/ai-development.json`에 검증 이미지, 허용 경로와 검사 명령을 지정합니다. [수동 머지 예제](examples/manual/ai-development.json) · [자동 머지 예제](examples/automatic/ai-development.json)
2. 적용할 엔진의 검증된 전체 SHA를 체크아웃하고 아래 명령으로 소비 저장소의 작업 브랜치에 표준 호출부를 생성한 뒤 검사합니다.
3. 도입 PR에서 호환성 검사와 필수 CI를 확인합니다. 도입 후 작은 이슈에서 수동 머지를 먼저 검증합니다.

```sh
npm ci --ignore-scripts
node scripts/adopt.ts ../project
node scripts/adopt.ts ../project --check
```

## 개발

엔진을 수정할 때는 [로컬 검증과 기여 절차](docs/engine-review.md#로컬-검증-도구)를 따릅니다.

[전체 문서](docs/README.md) · [버전 갱신과 복귀](docs/updates.md) · [변경 이력](CHANGELOG.md) · [공통 벤치마크](benchmarks/README.md)

공급자 요청 처리와 사용량 집계는 [commit-trail의 공개 구현](https://github.com/han41858/commit-trail/tree/9900d42920e92b754626cbd78b57454f7873d9d4/.github/scripts/ai-development)을 바탕으로 수정했습니다. [원저작권과 MIT 고지](src/model/LICENSE.md)를 유지합니다.

정식 릴리스의 엔진 갱신과 ai-native의 공통 지침 변경은 독립적으로 요청됩니다. 지원 범위, 필수 검사, 중단 및 복귀는 [공통 동기화](docs/sync.md)를 참고하세요.
