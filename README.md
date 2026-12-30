<p align="center">
  <img src="docs/logo.svg" alt="AI 개발 워크플로 로고" width="160">
</p>

# AI 개발 워크플로

한 프로젝트에서 발견한 자동 개발 장애를 한 번 고치고, 여러 저장소가 [고정 SHA와 필요한 호출부를 갱신해](docs/updates.md) 같은 수정과 회귀 검사를 받아 쓰는 GitHub Action입니다. 공통 운영 기준은 [ai-native](https://github.com/han41858/ai-native/blob/main/docs/ai-automation.md), 설계 근거는 [이슈 31](https://github.com/han41858/ai-native/issues/31)에 있습니다.

**v3 엔진에서 개발 승인이 검증 후 기본 브랜치로의 자동 머지와 이슈 종료를 포함합니다.** 수동 머지가 필요하면 개발 승인 전에 `ai:manual-merge`를 붙입니다. 설정 버전 2는 유지합니다. 기존 설치는 [전환 절차](docs/v3-transition.md)를 확인하세요.

[공통 모델 실행 모듈](docs/model-runtime.md)은 단일 공급자로 구조화 분석을 수행합니다. xAI 지원은 이 모듈에 한정하며 자동 개발의 모델 구성은 [모델 프로필](docs/configuration.md#모델-프로필)에서 선택합니다.

## 동작

1. 쓰기 권한자의 `ai:develop`은 개발과 독립 리뷰를 승인합니다. 기본 모델 프로필은 `adaptive`입니다. 후보는 자격 증명과 네트워크를 차단한 Docker에서 검사합니다.
2. Draft PR을 열고 개발과 다른 모델이 독립 리뷰합니다. 신규 작업은 모든 프로필에서 OpenAI의 서로 다른 모델이 개발과 리뷰를 맡습니다. 기본값인 `adaptive`는 [정해진 실패 신호와 남은 예산을 확인해](docs/configuration.md#모델-프로필) 최대 한 번 상위 모델로 전환합니다. [모델 프로필](docs/configuration.md#모델-프로필)에서 `balanced`, `fast`, Sol과 Astra가 병렬로 검토하는 `quality`도 선택할 수 있습니다. 차단 지적만 한도 안에서 보완합니다.
3. 필수 CI와 독립 리뷰를 확인합니다. `preview`가 있으면 작업 브랜치 결과물을 제공하고 사람 확인을 기다립니다. 자동 머지는 대상 브랜치별로 직렬화하고 기준 갱신 시 다시 검사합니다.
4. 개발·CI·프리뷰 게시가 끝나거나 PR이 머지되면 [후속 작업 대조](docs/operations.md#후속-작업-대조)가 현재 이슈·PR을 확인합니다. 예약은 없으며 이벤트 누락과 장애는 수동으로 복구합니다. 머지가 확인되면 이슈의 완료 종료까지 확인합니다.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/flow-dark.svg">
    <img src="docs/flow-light.svg" alt="개발 라벨 부여에서 개발 Job, 완료 Job, 후속 Job을 거쳐 이슈 완료 종료까지의 동작 순서도. 정해진 실패 신호와 남은 예산에 따라 최대 한 번 상위 모델로 전환해 기존 후보를 보완하거나 원본에서 재개발하고, 한도를 소진하면 사람 확인으로 멈춤" width="760">
  </picture>
</p>

## 시작하기

- [도입과 권한 설정](docs/adoption.md) · [설정 참고](docs/configuration.md) · [운영](docs/operations.md) · [장애 대응](docs/troubleshooting.md) · [버전 갱신과 복귀](docs/updates.md) · [공통 동기화](docs/sync.md)
- 엔진 기여자용 [검토 지침](docs/engine-review.md) · [v3 설계 제안](docs/v3-design.md) · [엔진 교체와 수동 처리](docs/v3-transition.md)
- [수동 머지 예제](examples/manual/ai-development.json)는 `ai:manual-merge`와 `ai:develop`을 함께 사용하는 시나리오입니다. [자동 머지 예제](examples/automatic/ai-development.json)는 `ai:develop`을 사용합니다. 두 예제 모두 실제 역할과 보류 여부는 이슈 라벨로 결정합니다.
- 자동화 코드는 이 저장소에서 관리합니다. 소비 저장소에는 프로젝트 정책과 CI, [호출부](templates)만 둡니다.

## 개발

Node.js 24, Git 2.38 이상, Linux Docker가 필요합니다.

```sh
npm ci --ignore-scripts
npm run check
TEST_DOCKER=1 npm run check
```

기본 검사는 로컬 Git과 모의 GitHub·모델 응답을 사용합니다. Docker 실행을 켜면 예제의 실제 포맷·검사 명령과 격리 조건까지 확인합니다. 공통 CI는 의존성 설치 전 엔진 로드와 actionlint 검사도 수행합니다.

공급자 요청 처리, 사용량 집계와 관련 테스트는 [commit-trail의 공개 구현](https://github.com/han41858/commit-trail/tree/9900d42920e92b754626cbd78b57454f7873d9d4/.github/scripts/ai-development)을 바탕으로 수정했습니다. [원저작권과 MIT 고지](src/model/LICENSE.md)를 유지합니다.
