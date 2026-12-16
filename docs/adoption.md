# 도입과 권한 설정

## 사전 조건

이 버전은 GitHub.com에서 기본 브랜치가 개발 기준이자 PR 대상인 저장소, Linux 호스팅 러너, Docker, 일반 파일 트리를 지원합니다. 별도 통합 브랜치, Git 서브모듈·심볼릭 링크, 자체 머지 대기열, 독립 요청형 모델 실행기, 배포는 자동으로 전환하지 않습니다. 해당 프로젝트의 기존 승인을 유지하고 호환성을 먼저 검토하세요.

1. 기존 자동화의 신규 승인을 중지하고 미결 PR, 실행, 예약, 누적 사용량과 예산을 확인합니다. 기존 엔진이 진행 중인 작업을 마치거나 사람이 인계한 뒤 도입합니다. 엔진 두 개가 같은 라벨을 처리하지 않도록 합니다.
2. 기본 브랜치의 PR 보호와 필수 검사를 설정합니다. 머지가 운영 배포를 시작하는 경우 배포 대상과 위임 범위, 별도 승인 조건을 먼저 기록합니다. 개발 라벨은 별도 배포 승인을 대신하지 않습니다. `ai-development` Environment의 배포 브랜치를 **해당 기본 브랜치 하나**로 제한하고 필요한 검토자를 설정합니다. 비밀은 이 Environment에서만 관리합니다. 작업 브랜치나 PR 정의에서 쓸 수 있는 저장소 공통 비밀로 두지 않습니다.
3. GitHub Actions가 승인된 외부 Action을 전체 커밋 SHA로 실행할 수 있는지 확인합니다. 포크와 같은 저장소 PR에서 실행하는 CI는 읽기 전용으로 두고 후보에 보호된 토큰을 전달하지 않습니다. PR에서 바뀐 코드가 다른 CI·프리뷰·설치 스크립트에 미치는 영향도 확인합니다.
4. 모델 공급자에게 보낼 수 있는 이슈·코드·지침 범위를 정합니다. 모델에는 이슈 제목·본문, 루트 `AGENTS.md`, 허용 경로의 탐색 결과와 후보 diff가 전달될 수 있습니다. 저장소에 비밀이 포함되어 있으면 도입 전에 제거합니다.

## 변수와 자격 증명

| 종류 | 이름                                  | 용도                                                                                                                        |
| ---- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 변수 | `AI_CODEX_MODEL`, `AI_CLAUDE_MODEL`   | 각각 OpenAI Responses API와 Anthropic Messages API에서 구조화 응답·도구를 지원하는 모델 ID. 기본값 없음                     |
| 비밀 | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | 개발·교차 리뷰용 키. 두 키 모두 필요                                                                                        |
| 비밀 | `AI_STATE_KEY`                        | 저장소마다 다른 무작위 상태 서명 키. 32바이트 이상을 생성해 인코딩하여 보관                                                 |
| 비밀 | `AI_GITHUB_TOKEN`                     | 작업 브랜치 게시, Draft PR 생성·준비 전환과 자동 머지에 사용하는 단일 PAT. 대상 저장소의 Contents와 Pull requests 읽기/쓰기 |

PR의 CI를 시작할 수 있는 fine-grained PAT를 대상 저장소로 제한하고 보호 규칙 우회 권한을 주지 않습니다. 개발과 완료 Job이 같은 PAT를 받으므로 두 Job 모두 쓰기 권한이 있습니다. 엔진은 완료 단계에서만 승인, 최신 HEAD와 필수 검사를 다시 확인한 뒤 머지를 요청합니다. 기본 브랜치에서 PR과 최신 기준의 필수 검사를 강제합니다. 사전 점검은 저장소 권한·보호 상태, PR 조회, 댓글 쓰기와 Git push 사전 확인입니다. 실제 PR 생성 권한이나 조직 정책 통과까지 보장하지 않습니다.

`GITHUB_TOKEN`은 개발·완료에서 Issues 쓰기와 Contents·Pull requests·Actions·Deployments 읽기, 독립 대조에서 Actions·Issues 쓰기와 Pull requests·Contents 읽기를 사용합니다. 대조 작업은 상위 진행 댓글과 종료를 처리하며 `AI_GITHUB_TOKEN`과 모델 API 키를 받지 않습니다. 호환성 검사는 Contents·Issues 읽기로 설정과 [여섯 라벨](operations.md)을 확인합니다. 관리자가 실제 라벨을 먼저 등록하세요.

비공개 GHCR 검사 이미지를 사용하려면 개발·완료 작업에 `packages: read`를 추가하고 합성 Action에 `private-ghcr: 'true'`를 지정합니다. GHCR 패키지의 Actions 접근 설정에서 호출 저장소에 읽기 권한을 부여하세요. 이미지는 기존처럼 `ghcr.io/…@sha256:…`로 고정합니다. 공개 이미지 호출은 기존 설정을 사용하며, 이 옵션을 제거하면 이전 pull 방식으로 돌아갑니다.

## 설정과 설치

[수동 예제](../examples/manual/ai-development.json)를 소비 저장소의 `.github/ai-development.json`으로 복사해 실제 값으로 바꿉니다. 예제의 `format.mjs`, 테스트와 CI는 예제 전용입니다. 운영 저장소는 자신의 명령과 워크플로를 유지합니다.

| 항목                            | 지정할 값                                                                                                                                             |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`, `repository`, `base` | 설정 버전 2, 대소문자를 포함한 `owner/repo`, 보호된 기본 브랜치                                                                                       |
| 개발·머지 정책                  | 개발자와 머지 보류는 이슈 라벨로 결정하며 이전 developer·merge 키는 거부합니다.                                                                       |
| `allow`, `protect`              | 파일 전체 경로 또는 `/`로 끝나는 디렉터리. 보호 우선. Git 내부·워크플로·키·환경 파일과 루트 지침 등은 추가 차단                                       |
| `image`                         | 도구와 잠금 파일 기준 의존성이 준비된 이미지의 `@sha256:…` 고정 참조. `/bin/sh`, `cp`와 지정 명령이 필요                                              |
| `format`, `checks`              | 고유 영문 이름, 명령, 초 단위 제한. 포맷 명령에서 `"$@"`는 삭제를 제외한 변경 파일입니다. 필수 검사 한 개 이상 필요                                   |
| `ci.workflow`, `ci.jobs`        | `pull_request` CI 파일명과 최신 실행에서 각각 한 번 보고되는 Job 표시 이름. 정적인 이름과 명시적인 `timeout-minutes` 필요                             |
| `limits`                        | 개발·리뷰별 턴, 요청별 입력 바이트와 출력 토큰, 편집 수, 무응답·요청 제한 밀리초, 누적 요청·보완·단계별 보완·기준 갱신·시도 횟수, Job별 처리 시간(분) |
| `sequential`, `closeParent`     | 순차 처리 허용 여부와 상위 자동 종료 여부입니다. 직접 하위 전체의 완료가 곧 상위 완료인 경우에만 closeParent를 true로 둡니다. 생략 시 집계만 합니다.  |
| `preview`                       | artifact 또는 environment와 전용 host나 vercel 설정을 지정합니다. 설정 없이 preview가 요청되면 머지를 차단합니다.                                     |

필수 검사가 없거나 실행할 수 없으면 게시하지 않습니다. 검사 컨테이너는 외부 통신·호스트 비밀·Docker 소켓을 제공하지 않습니다. 포맷은 임시 복사본에서 실행하고 다른 파일의 변경을 거부합니다. 검사는 읽기 전용 마운트를 컨테이너 내부의 임시 디렉터리에 복사한 뒤 실행합니다. 각 검사 단계의 산출물은 다음 단계로 전달되지 않습니다.

검토한 엔진 커밋의 깨끗한 작업 디렉터리에서 실행합니다. 대상은 별도 작업 브랜치가 준비된 **로컬 경로**입니다.

```sh
npm ci --ignore-scripts
node scripts/adopt.ts ../project
node scripts/adopt.ts ../project --check
```

설치기는 현재 엔진 HEAD로 호출부 세 파일을 생성합니다. 프로젝트 정책, CI, GitHub 설정과 원격 브랜치는 변경하지 않습니다. 기존 파일이 템플릿과 다르면 덮어쓰지 않습니다. [선택 업데이트](updates.md)를 원하면 `--updates`를 사용합니다. 설치 diff와 권한, 보호 설정, CI가 실제 보고하는 이름을 검토하고 프로젝트의 기존 PR 절차를 거칩니다.

## 연동 목록

| 파일                        | 외부에서 참조하는 값                                                                                                                                     |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai-development.yml`        | AI 자동 개발, 실행 이름의 `이슈 #<번호>`, 두 개발 라벨 추가와 프리뷰·수동 보류 제거, 수동 입력 `issue`와 `resume`, 개발 및 독립 리뷰 → 기준 확인 및 머지 |
| `ai-reconcile.yml`          | AI 후속 작업 대조, 누락된 실행 찾기. 매시 17분·47분과 수동 실행                                                                                          |
| `ai-compatibility.yml`      | AI 개발 설정 검사, 자동 개발 호환성. PR·매주·수동 실행                                                                                                   |
| `ci.yml` 또는 프로젝트별 CI | 정책의 `ci.jobs`, 자동 머지 Ruleset에 같은 이름 사용. 예제는 `테스트`와 `단위 테스트`                                                                    |
| 엔진 저장소 `ci.yml`        | CI, 엔진 및 회귀 테스트                                                                                                                                  |

자동 머지에는 squash 허용과 최신 기준 갱신을 강제하는 필수 상태 검사 Ruleset이 필요합니다. 승인 요건을 유지하고 우회가 없는지 관리자가 확인합니다. 이 엔진이 저장소 설정을 생성하거나 변경하지 않습니다.

## 작업 브랜치 프리뷰 연결

프로젝트의 PR CI 또는 Git 연동이 결과물을 생성합니다. 엔진은 PR을 게시하고 현재 HEAD의 결과를 조회해 이슈에 링크합니다. 별도 빌드 명령이나 배포 토큰을 엔진에 넘기지 않습니다. 이슈에서 뒤늦게 요청할 수 있으므로 AI 작업 브랜치의 모든 HEAD에서 생성하거나 프로젝트가 라벨 이벤트로 해당 HEAD의 생성을 보장해야 합니다.

- **ZIP** — [예제 CI](../examples/automatic/ci.yml)는 테스트 후 같은 저장소의 AI PR HEAD에서 예제 소스를 `preview`라는 Actions artifact로 게시합니다. 실제 앱에서는 설치 파일 경로로 바꾸고 같은 이름의 최신 산출물 하나만 유지합니다. 필요하면 해당 SHA에서 읽기 전용 격리 빌드를 수행합니다.
- **배포 URL** — [설정 예제](../examples/manual/ai-development.json)의 environment는 GitHub Deployment 환경 이름입니다. 프로젝트의 Vercel 연동 등이 실제 HEAD에 성공 상태와 고유한 HTTPS environment_url을 기록해야 합니다. host에는 가능한 한 좁은 도메인을 지정합니다. 공용 접미사 대신 프로젝트 전용 호스트를 사용하세요. 해당 호스트와 하위 도메인만 허용하며 인증정보·쿼리·프래그먼트가 있는 URL은 거부합니다. PR 댓글만 게시하는 연동은 Deployment 기록을 추가해야 합니다.
- **고정 호스트** — 예제의 `preview.example.com`을 프로젝트가 관리하는 실제 도메인으로 교체합니다. `build-17.preview.example.com`은 허용되지만 `other-preview.example.com`은 제외됩니다. 공용 호스트 `vercel.app`은 설정 단계에서 거부합니다.
- **Vercel 동적 호스트** — 아래 예시처럼 `preview`에서 `environment`와 `vercel`을 함께 지정합니다. `project`와 `scope`는 실제 생성된 배포 주소의 프로젝트명과 소유자 또는 팀의 슬러그입니다. `host`와 함께 지정할 수 없습니다.

```json
{
  "preview": {
    "environment": "Preview",
    "vercel": { "project": "sample-app", "scope": "demo-team" }
  }
}
```

Vercel 모드에서는 `sample-app-<빌드 ID>-demo-team.vercel.app`처럼 빌드 ID만 소문자 영숫자 9자리로 바뀌는 주소를 허용합니다. 브랜치 별칭이나 이름이 잘린 주소는 지원하지 않습니다. 기본 직접 게시 모드에서는 현재 PR HEAD와 환경이 일치하는 Deployment와 그 최신 Status의 작성자가 모두 GitHub의 `vercel[bot]`(Bot, ID 35613825)이고 최신 상태가 성공해야 합니다. 작성자가 다르거나 최신 상태가 실패하면 이전 성공 기록을 사용하지 않고 머지를 보류합니다.

호스트 형식은 URL 범위를 제한합니다. 배포 출처는 Deployment와 최신 Status의 작성자를 모두 검사해 확인합니다. 동일한 SHA와 환경에서 GitHub가 반환한 첫 배포만 검사하므로 여러 프로젝트가 한 환경을 공유하는 구성은 지원하지 않습니다. 프로젝트별로 전용 환경 이름을 사용하세요. 같은 저장소에서 배포 권한을 가진 다른 워크플로도 같은 Actions 봇으로 게시할 수 있습니다. 환경을 공유하면 다른 워크플로가 게시한 주소가 먼저 선택되어 출처 검증 전에 `preview_host`로 중단될 수 있습니다.

병렬 PR을 지원하려면 다른 PR의 배포 후에도 기존 배포 상태가 `success`로 유지되는지 확인하세요. 최신 상태가 `inactive`로 바뀌면 해당 PR의 머지를 보류합니다.

- 프로젝트의 프리뷰는 운영 데이터와 비밀값에 접근하지 않도록 분리합니다. 대상 접근 권한과 결과물 내용을 사람이 확인합니다. 만료되었거나 생성되지 않은 산출물은 프로젝트에서 재생성하고 같은 이슈 번호로 대조합니다.

### GitHub Actions가 Vercel API 검증 후 게시하는 경우

프로젝트의 보호된 기본 브랜치에서 검증을 담당하는 워크플로를 지정합니다. `publisher`를 생략하면 기존 Vercel 직접 게시만 허용합니다. 두 방식 사이에 자동 전환은 없습니다.

```json
{
  "preview": {
    "environment": "app-preview",
    "vercel": {
      "project": "sample-app",
      "scope": "demo-team",
      "publisher": { "workflow": "publish.yml", "projectId": "prj_123" }
    }
  }
}
```

설치 및 호환성 검사는 `.github/workflows/`에 지정한 파일이 있고 아래 세 이벤트 중 하나 이상을 선언했는지 확인합니다. 실제 실행 조건과 입력 검증은 해당 워크플로에서 확인하세요.

1. 지정 워크플로는 `issues`, `workflow_run` 또는 `repository_dispatch`로 기본 브랜치에서 실행합니다. 워크플로와 사용하는 Actions를 보호하고 후보 코드를 실행하지 않습니다. 이슈 라벨로 요청을 받으면 `issues.labeled`에서 대상 라벨과 부여자의 저장소 쓰기 권한을 확인합니다. 이슈 본문, PR CI 산출물, dispatch 페이로드는 검증 기록의 근거로 사용하지 않습니다. 대상 식별자를 단서로 GitHub API에서 PR의 저장소와 현재 HEAD를 다시 조회하고 Vercel API에서 프로젝트 ID, 커밋, 비운영 배포, READY 상태, 배포 ID와 고유 URL을 확인합니다.
2. 기본 `GITHUB_TOKEN`으로 현재 HEAD에 `production_environment: false`인 Deployment와 같은 환경의 성공 Status를 게시합니다. 병렬 PR의 이전 배포가 비활성화되지 않도록 성공 Status에 `auto_inactive: false`를 지정합니다. 임시 프리뷰 Deployment에는 `transient_environment: true`를 지정하세요. 두 작성자 모두 `github-actions[bot]`(Bot, ID 41898282)이어야 합니다. Status의 `environment_url`에는 경로나 끝 슬래시 없는 고유 HTTPS 주소를, `log_url`에는 `https://github.com/OWNER/REPO/actions/runs/RUN_ID`를 지정합니다. 이전 기록을 재사용할 때도 검증 근거가 일치해야 합니다. 근거가 없으면 다시 검증한 후 새 Status와 기록을 발행하세요.
3. 기록 값은 GitHub와 Vercel API에서 확인한 값만 사용합니다. 아래 순서의 JSON 배열을 UTF-8로 공백·개행 없이 직렬화해 SHA-256 소문자 16진수 해시를 구합니다. GitHub ID와 번호는 정수입니다. 같은 실행에서 이 배열을 담은 JSON 파일을 `ai-preview-v1-<Vercel 배포 ID>-<해시>` 이름의 Actions 아티팩트로 업로드합니다. 한 실행에 여러 PR이 있으면 각 결과를 별도로 게시합니다.

배열 순서는 저장소 전체 이름, PR 번호, PR HEAD 전체 SHA, 환경, Vercel 프로젝트 ID, Vercel 배포 ID, 고유 URL, GitHub Deployment ID, 최신 Status ID, 워크플로 실행 ID, 실행 시도 번호입니다.

```text
["example/manual",8,"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","app-preview","prj_123","dpl_test","https://sample-app-a1b2c3d4e-demo-team.vercel.app",21,31,17,1]
```

위 예시의 아티팩트 이름은 `ai-preview-v1-dpl_test-22b184a8ec81b63af4c005b0813ad685555853912c18175e560d143bdb7be46e`입니다. 해시는 기록을 대조하는 값입니다. 게시 출처는 GitHub API에서 지정 워크플로의 성공한 실행과 그 실행에 속하는 유효한 아티팩트를 확인해 판정합니다. 엔진은 파일을 내려받지 않고 이름의 해시를 재계산해 대조합니다. 실행의 SHA는 기본 브랜치 코드에 해당하며 PR HEAD는 검증 기록에 별도로 포함됩니다. 재실행, 새 Status 또는 배포 변경으로 기록이 바뀌면 승인을 다시 받습니다.

## 선행 작업과 편집 범위 호환 설정

기존 개발 규칙을 유지해야 하는 저장소만 `.github/ai-development.json`에 아래 항목을 추가합니다. 두 옵션을 생략하면 기존 v2 선행 작업 규칙과 경로 목록을 그대로 사용합니다. 예시의 브랜치와 파일 목록은 프로젝트에 맞게 바꾸세요.

```json
{
  "dependencies": {
    "body": true,
    "githubCompletion": true,
    "previousBases": ["dev"]
  },
  "allow": ["src/", "docs/", "tests/", "README.md"],
  "protect": ["docs/operations.md"],
  "edits": {
    "extensions": [".md", ".ts", ".tsx", ".css"],
    "extraFiles": ["tests/rules.mjs"],
    "excludeHidden": true,
    "excludePatterns": ["*.config", "*.config.*"],
    "strictNames": true,
    "maxPathLength": 250
  }
}
```

### 선행 작업

- `body`를 켜면 같은 저장소의 이슈 본문에 `선행 이슈: #12` 또는 `선행 PR: #15`를 한 줄에 하나씩 적습니다. 같은 참조는 한 번만 반영합니다. GitHub의 차단 관계, 순차 상위에서 앞선 하위 이슈, 본문에 지정한 이슈와 PR을 모두 확인합니다. 예시로 적은 선언도 해석되므로 실제 조건만 기재하세요.
- 직접 지정한 PR은 해당 저장소에 머지되어야 합니다. 기본 브랜치 또는 `previousBases`에 명시한 과거 기준 브랜치로 머지한 커밋이 현재 기본 브랜치 이력에 있어야 합니다. 과거 브랜치를 PR 대상으로 사용하도록 변경하지 않습니다.
- `githubCompletion`은 선행 이슈에 공통 엔진 기록이 없거나 지원하는 구형 완료 형식만 있는 경우에 사용합니다. GitHub에서 완료로 닫혔고 중단 라벨이 없으며, GraphQL의 `closedByPullRequestsReferences`에서 확인한 같은 저장소의 PR 중 하나 이상이 위 머지 조건을 충족해야 합니다. 단순 언급이나 댓글의 PR 번호만으로 인정하지 않습니다.
- 구형 완료 형식은 서명과 engine 필드가 없고 최상위 version이 1이며 issue, pr, completed 상태가 common의 issue, pullNumber, status와 일치하는 기록입니다. 서명과 engine 필드가 없는 schemaVersion 1의 merged 기록도 issue, pullNumber, status가 common과 일치하면 지원합니다. 서명된 기록은 기존 검증을 유지합니다. 손상된 서명이나 중복 기록에는 대체 경로가 없습니다. 이 옵션으로 구형 작업을 재개하거나 머지·상위 자동 종료를 승인하지 않습니다.

### 편집 제한

- `extensions`는 대소문자를 구분하며 `extraFiles`는 확장자만 예외로 허용하는 정확한 파일 경로입니다. 모든 파일은 기존 `allow` 안에 있어야 하고 내장 보호 규칙, `protect` 및 다른 제외 조건이 우선합니다.
- `excludeHidden`은 점으로 시작하는 경로 요소를 차단합니다. `excludePatterns`는 각 디렉터리명과 파일명에 대소문자를 구분하지 않고 적용합니다. 영문·숫자와 점, 밑줄, 하이픈, 단일 별표를 사용할 수 있습니다. `strictNames`는 유니코드 문자·숫자와 점, 밑줄, 하이픈만 허용합니다. `maxPathLength`는 저장소 상대 경로의 최대 길이입니다.
- `edits.existingOnly`에 `["api/", "e2e/"]`처럼 디렉터리를 지정하면 그 아래에서 기준 커밋에 있는 일반 파일의 내용만 수정합니다. 생성·삭제·이름 변경과 실행 권한 변경을 차단합니다. 위반 시 즉시 사람 확인으로 전환합니다. 새 파일이 필요한 작업은 승인 전에 경로와 작업 범위를 조정하세요.
- `edits.patterns`에 `{"e2e/": ["*.spec.ts"]}`를 지정하면 해당 디렉터리 바로 아래의 일치하는 파일만 편집합니다. 대소문자를 구분하며 하위 디렉터리는 포함하지 않습니다. 상위와 하위 디렉터리의 패턴을 중첩해서 지정하면 설정을 거부합니다. `patterns`는 쓰기에만 적용하므로 기존 조회 범위 안의 도우미 파일을 읽을 수 있습니다. 확장자·제외 조건과 보호 규칙은 조회에도 적용합니다. 패턴에는 영문·숫자와 점, 밑줄, 하이픈, 단일 별표를 사용할 수 있습니다. 두 설정 모두 기존 허용 범위를 좁힙니다.
- 편집, 포맷 결과, 기준 갱신 및 게시 직전의 변경 경로를 검사합니다. 삭제도 검사하며 이름 변경은 원래 경로와 새 경로를 모두 확인합니다.

### 수동 재개 입력 갱신

세 호출부를 같은 SHA로 갱신하고 `ai-development.yml`의 새 입력도 반영합니다. 설치 스크립트는 직전 표준 호출부와 비공개 GHCR 호출부를 인식합니다. 별도 수정이 있으면 템플릿과 수동으로 대조하세요. 복귀할 때는 기존 호출부 전체와 설정을 함께 복원합니다. 진행 중인 작업은 설정 해시가 동일해야 하므로 편집 규칙 변경은 작업 완료 후 적용하세요.

`closeParent: false`이면 상위 종료와 프로젝트별 통합 검증은 저장소에서 담당합니다. 기본 GitHub 토큰으로 자식을 닫으면 다른 워크플로의 `issues.closed` 실행이 생략될 수 있습니다. 독립적인 주기 검사 또는 명시적 호출로 검증을 보장하고 기존 순차 예약은 중복 실행하지 마세요.
