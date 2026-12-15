# AI 개발 워크플로

한 프로젝트에서 발견한 자동 개발 장애를 한 번 고치고, 여러 저장소가 고정 SHA를 갱신해 같은 수정과 회귀 검사를 받아 쓰는 GitHub Action입니다. 공통 운영 기준은 [ai-native](https://github.com/han41858/ai-native/blob/main/docs/ai-automation.md), 설계 근거는 [이슈 31](https://github.com/han41858/ai-native/issues/31)에 있습니다.

**첫 도입은 수동 머지로 시작하세요.** 초기 구현은 GitHub.com의 보호된 기본 브랜치를 개발 기준과 PR 대상으로 사용합니다. 실제 운영 저장소 도입, 모델 비용 지출, 자동 머지와 배포는 각각 별도 승인 대상입니다.

## 동작

1. 쓰기 권한자의 `ai:develop` 승인을 확인한 뒤 이슈별로 개발하고, 자격 증명과 네트워크를 차단한 Docker에서 후보를 검사합니다.
2. Draft PR을 열고 개발과 다른 공급자가 독립 리뷰합니다. 차단 지적만 한도 안에서 보완합니다.
3. PR을 검토 준비로 바꾸고 대상 브랜치별로 한 건씩 처리합니다. 기본은 필수 CI 통과 후 수동 머지 대기입니다. 자동 머지 승인 시 머지 차례에서만 기준을 갱신하고 새 HEAD의 검사·리뷰·CI를 확인합니다.
4. 별도 워크플로가 실행 누락과 중단을 찾아 실제 이슈·PR과 대조합니다. 머지가 확인되면 이슈의 완료 종료까지 확인합니다.

## 시작하기

- [도입과 권한 설정](docs/adoption.md) · [운영과 복구](docs/operations.md) · [버전 갱신과 복귀](docs/updates.md)
- [수동 머지 예제](examples/manual/ai-development.json)는 Claude 개발과 Codex 리뷰, [자동 머지 예제](examples/automatic/ai-development.json)는 반대 배정입니다. 예제 이름과 모델 배정은 운영 권한을 부여하지 않습니다.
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
