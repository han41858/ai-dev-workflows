<p align="center">
  <img src="docs/logo.svg" alt="AI 개발 워크플로 로고" width="160">
</p>

# AI 개발 워크플로

한 프로젝트에서 발견한 자동 개발 장애를 한 번 고치고, 여러 저장소가 고정 SHA를 갱신해 같은 수정과 회귀 검사를 받아 쓰는 GitHub Action입니다. 공통 운영 기준은 [ai-native](https://github.com/han41858/ai-native/blob/main/docs/ai-automation.md), 설계 근거는 [이슈 31](https://github.com/han41858/ai-native/issues/31)에 있습니다.

**설정 v2에서는 개발 승인이 검증 후 기본 브랜치로의 자동 머지와 이슈 종료를 포함합니다.** 수동 머지가 필요하면 개발 승인 전에 `ai:manual-merge`를 붙입니다. 기존 설치는 [전환 절차](docs/updates.md)를 확인하세요.

## 동작

1. 쓰기 권한자의 `ai:develop`은 Codex 개발, `ai:develop:claude`는 Claude 개발을 승인합니다. 함께 있으면 Codex가 우선합니다. 후보는 자격 증명과 네트워크를 차단한 Docker에서 검사합니다.
2. Draft PR을 열고 개발과 다른 공급자가 독립 리뷰합니다. 차단 지적만 한도 안에서 보완합니다.
3. 필수 CI와 독립 리뷰를 확인합니다. `preview`가 있으면 작업 브랜치 결과물을 제공하고 사람 확인을 기다립니다. 자동 머지는 대상 브랜치별로 직렬화하고 기준 갱신 시 다시 검사합니다.
4. 별도 워크플로가 실행 누락과 중단을 찾아 실제 이슈·PR과 대조합니다. 머지가 확인되면 이슈의 완료 종료까지 확인합니다.

```mermaid
flowchart TD
    start(["쓰기 권한자가 이슈에 개발 라벨 부여<br/>ai:develop · ai:develop:claude"])
    reconcile[["대조 워크플로 · 30분마다<br/>대기 · 중단을 실제 이슈 · PR과 대조"]]
    human[/"사람 확인 상태<br/>needs_human · ci_failed"/]

    subgraph dev ["개발 Job"]
        pre{"승인 · 정책 ·<br/>선행 작업 확인"}
        waitDep(["선행 완료 대기"])
        code["개발 모델이 변경 제안<br/>탐색과 편집 계획만, 셸 없음"]
        check{"격리된 Docker에서<br/>포맷 · 검사"}
        draft["작업 브랜치 게시 · Draft PR"]
        review{"다른 공급자의<br/>독립 리뷰"}
        ready["검토 준비로 전환"]
    end

    subgraph done ["완료 Job · 대상 브랜치별 직렬"]
        ci{"필수 CI"}
        waitCi(["CI 대기"])
        ciFailed[/"사람 확인 · ci_failed"/]
        base{"자동 머지이고<br/>기준 브랜치가 바뀜?"}
        refresh["기준 갱신 ·<br/>재검사 · 재리뷰"]
        preview{"preview 라벨?"}
        waitPreview(["결과물 제공 ·<br/>사람 확인 대기"])
        hold{"ai:manual-merge?"}
        waitMerge(["사람의 머지 대기"])
        merge["재확인 후 squash 머지"]
    end

    close(["이슈 완료 종료"])

    start --> pre
    reconcile -. "누락된 단계부터 재실행" .-> pre
    human -. "원인 해결 후 수동 재개" .-> pre
    pre -- "선행 미완료" --> waitDep
    pre -- "통과" --> code
    code --> check
    check -- "실패 · 보완" --> code
    check -- "통과" --> draft
    draft --> review
    review -- "차단 지적 · 보완" --> code
    review -- "통과" --> ready
    ready --> ci
    ci -- "진행 중" --> waitCi
    ci -- "실패" --> ciFailed
    ci -- "통과" --> base
    base -- "예" --> refresh
    refresh --> ci
    base -- "아니오" --> preview
    preview -- "있음" --> waitPreview
    waitPreview -- "라벨 제거로 확인" --> hold
    preview -- "없음" --> hold
    hold -- "있음" --> waitMerge
    hold -- "없음" --> merge
    waitMerge -- "머지 확인" --> close
    merge --> close
```

한도 초과, 권한 오류, 승인이나 기준의 불일치는 어느 단계에서든 사람 확인 상태로 멈춥니다. 대기 상태의 세부와 복구 방법은 [운영과 복구](docs/operations.md)에 있습니다.

## 시작하기

- [도입과 권한 설정](docs/adoption.md) · [운영과 복구](docs/operations.md) · [버전 갱신과 복귀](docs/updates.md)
- [수동 머지 예제](examples/manual/ai-development.json)는 `ai:manual-merge`와 `ai:develop:claude`를 함께 사용하는 시나리오입니다. [자동 머지 예제](examples/automatic/ai-development.json)는 `ai:develop`을 사용합니다. 두 예제 모두 실제 역할과 보류 여부는 이슈 라벨로 결정합니다.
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
