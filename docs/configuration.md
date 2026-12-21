# 프로젝트 설정 참고

[도입 절차](adoption.md)에 따라 `.github/ai-development.json`을 준비합니다. 모델과 자격 증명은 [변수와 자격 증명](adoption.md#변수와-자격-증명)에서 설정합니다.

## 설정 필드

| 항목                            | 지정할 값                                                                                                                                             |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`, `repository`, `base` | 설정 버전 2, 대소문자를 포함한 `owner/repo`, 보호된 기본 브랜치                                                                                       |
| 개발·머지 정책                  | 개발자와 머지 보류는 이슈 라벨로 결정하며 이전 developer·merge 키는 거부합니다.                                                                       |
| `allow`, `protect`              | 파일 전체 경로 또는 `/`로 끝나는 디렉터리. 보호 우선. Git 내부·워크플로·키·환경 파일과 루트 지침 등은 추가 차단                                       |
| `reviewReadOnly`                | 선택 사항. 독립 리뷰에서만 읽을 수 있는 보호 파일의 정확한 저장소 상대 경로 목록입니다.                                                               |
| `image`                         | 도구와 잠금 파일 기준 의존성이 준비된 이미지의 `@sha256:…` 고정 참조. `/bin/sh`, `cp`와 지정 명령이 필요                                              |
| `format`, `checks`              | 고유 영문 이름, 명령, 초 단위 제한. 포맷 명령에서 `"$@"`는 삭제를 제외한 변경 파일입니다. 필수 검사 한 개 이상 필요                                   |
| `ci.workflow`, `ci.jobs`        | `pull_request` CI 파일명과 최신 실행에서 각각 한 번 보고되는 Job 표시 이름. 정적인 이름과 명시적인 `timeout-minutes` 필요                             |
| `limits`                        | 개발·리뷰별 턴, 요청별 입력 바이트와 출력 토큰, 편집 수, 무응답·요청 제한 밀리초, 누적 요청·보완·단계별 보완·기준 갱신·시도 횟수, Job별 처리 시간(분) |
| `sequential`, `closeParent`     | 순차 처리 허용 여부와 상위 자동 종료 여부입니다. 직접 하위 전체의 완료가 곧 상위 완료인 경우에만 closeParent를 true로 둡니다. 생략 시 집계만 합니다.  |
| `preview`                       | artifact 또는 environment와 전용 host나 vercel 설정을 지정합니다. 설정 없이 preview가 요청되면 머지를 차단합니다.                                     |

필수 검사가 없거나 실행할 수 없으면 게시하지 않습니다. 검사 컨테이너는 외부 통신·호스트 비밀·Docker 소켓을 제공하지 않습니다. 포맷은 임시 복사본에서 실행하고 다른 파일의 변경을 거부합니다. 검사는 읽기 전용 마운트를 컨테이너 내부의 임시 디렉터리에 복사한 뒤 실행합니다. 각 검사 단계의 산출물은 다음 단계로 전달되지 않습니다.

`closeParent: false`이면 상위 종료와 프로젝트별 통합 검증은 저장소에서 담당합니다. 기본 GitHub 토큰으로 자식을 닫으면 다른 워크플로의 `issues.closed` 실행이 생략될 수 있습니다. [개발 실행 완료 신호와 서명 확인](operations.md#외부-상위-이슈-검증)을 사용하세요. 직접 머지 증빙과 엔진 완료는 구분합니다.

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

- `body`를 켜면 같은 저장소의 이슈 본문에 `선행 이슈: #12` 또는 `선행 PR: #15`를 한 줄에 하나씩 적습니다. 같은 참조는 한 번만 반영합니다. GitHub의 차단 관계, 순차 상위에서 앞선 하위 이슈, 본문에 지정한 이슈와 PR을 모두 확인합니다. 목록·인용·체크박스 기호나 강조가 붙은 줄도 같은 선언으로 해석합니다. `선행 이슈`나 `선행 PR`로 시작하지만 형식이 다른 줄은 `dependency_reference`로 중단합니다. `## 선행 이슈`나 `## 선행 PR` 제목을 두면 다음 제목 전까지를 한 구간으로 보고 구간마다 확인합니다. 구간에 선언이 없거나 `- #12`처럼 번호만 적은 줄이 있으면 다른 곳에 정상 선언이 있어도 중단합니다. 예시로 적은 선언도 해석되므로 실제 조건만 기재하세요.
- 직접 지정한 PR은 해당 저장소에 머지되어야 합니다. 기본 브랜치 또는 `previousBases`에 명시한 과거 기준 브랜치로 머지한 커밋이 현재 기본 브랜치 이력에 있어야 합니다. 과거 브랜치를 PR 대상으로 사용하도록 변경하지 않습니다.
- `githubCompletion`은 선행 이슈에 공통 엔진 기록이 없거나 지원하는 구형 완료 형식만 있는 경우, 또는 중단된 작업을 별도 PR로 완료한 경우에 사용합니다. GitHub에서 완료로 닫혔고 중단 라벨이 없으며, GraphQL의 `closedByPullRequestsReferences`에서 확인한 같은 저장소의 PR 중 하나 이상이 위 머지 조건을 충족해야 합니다. 단순 언급이나 댓글의 PR 번호만으로 인정하지 않습니다.
- 서명된 기록은 `needs_human`, `failed`, `ci_failed`에서만 별도 PR을 인정합니다. 정책·작업 범위·해당 순차 계획이 일치하고 미확정 작업과 엔진 머지 기록이 없어야 합니다. 별도 종료 PR의 머지 시각은 서명된 중단 기록의 `updatedAt`보다 늦어야 합니다. 연결된 엔진 PR은 머지 없이 닫혀 있어야 하며 엔진 작업 브랜치나 해당 엔진 표식이 있는 PR은 대체 근거가 될 수 없습니다.
- 구형 완료 형식은 서명과 engine 필드가 없고 최상위 version이 1이며 issue, pr, completed 상태가 common의 issue, pullNumber, status와 일치하는 기록입니다. 서명과 engine 필드가 없는 schemaVersion 1의 merged 기록도 issue, pullNumber, status가 common과 일치하면 지원합니다. 서명된 `completed` 기록은 리뷰·CI·머지 검증을 그대로 유지합니다. 손상된 서명이나 중복 기록에는 대체 경로가 없습니다. GitHub 완료 증빙은 선행 조건에만 사용합니다. 원래 작업의 상태를 바꾸거나 작업 재개·머지·순서 재확정·상위 자동 종료를 승인하지 않습니다.

### 리뷰 전용 보호 파일

예를 들어 보호된 검증 스크립트를 문서와 대조할 때 아래 두 필드를 설정합니다.

```json
{
  "protect": ["checks/"],
  "reviewReadOnly": ["checks/verify.mjs"]
}
```

- `protect`로 지정한 파일 또는 보호 디렉터리 안의 파일만 등록합니다. `allow` 밖의 파일도 지정할 수 있습니다. 디렉터리, 와일드카드, 중복 경로, 내장 보호 대상은 허용하지 않습니다. 대괄호와 중괄호는 `app/[id]/page.tsx`, `routes/{slug}.ts`처럼 실제 파일명으로만 인식합니다. `*`와 `?`는 허용하지 않습니다. 생략하거나 빈 배열로 두면 예외가 없습니다.
- 독립 리뷰어에게 경로를 제공하고 `read_file` 요청이 있을 때만 검증된 후보 HEAD에서 해당 일반 텍스트 파일을 읽습니다. 목록과 검색에는 추가하지 않습니다. 개발 모델의 직접 조회는 차단하며 편집·포맷·게시 제한도 그대로 유지합니다.
- 파일 내용은 리뷰 모델 제공자에게 전달될 수 있습니다. 리뷰 요약이나 개발 모델로 전달되는 수정 요청을 통한 간접 노출은 차단을 보장할 수 없습니다. 검증용 정답처럼 개발 모델이 알아서는 안 되는 자료는 등록하지 마세요. 경로 검사로 파일 안의 비밀까지 식별할 수 없으므로 인증정보와 민감한 자료는 등록하지 마세요. 리뷰어는 파일 내용을 검토 자료로만 취급합니다.
- 설치와 호환성 검사에서는 경로 정책을 확인합니다. 리뷰 전용 목록에서 `id_rsa`, `secrets.json` 등 대표적인 민감 파일명도 거부합니다. 호환성 검사 로그에서 등록한 경로를 확인하세요. 후보에서 파일이 없거나 일반 텍스트가 아니면 내용을 제공하지 않습니다. 설정 변경은 진행 중인 작업을 마친 뒤 적용하고 이전 엔진으로 복귀할 때는 기존 설정도 함께 복원하세요.

### 편집 제한

- `extensions`는 대소문자를 구분하며 `extraFiles`는 확장자만 예외로 허용하는 정확한 파일 경로입니다. 모든 파일은 기존 `allow` 안에 있어야 하고 내장 보호 규칙, `protect` 및 다른 제외 조건이 우선합니다.
- `excludeHidden`은 점으로 시작하는 경로 요소를 차단합니다. `excludePatterns`는 각 디렉터리명과 파일명에 대소문자를 구분하지 않고 적용합니다. 영문·숫자와 점, 밑줄, 하이픈, 단일 별표를 사용할 수 있습니다. `strictNames`는 유니코드 문자·숫자와 점, 밑줄, 하이픈만 허용합니다. `maxPathLength`는 저장소 상대 경로의 최대 길이입니다.
- `edits.existingOnly`에 `["api/", "e2e/"]`처럼 디렉터리를 지정하면 그 아래에서 기준 커밋에 있는 일반 파일의 내용만 수정합니다. 생성·삭제·이름 변경과 실행 권한 변경을 차단합니다. 위반 시 즉시 사람 확인으로 전환합니다. 새 파일이 필요한 작업은 승인 전에 경로와 작업 범위를 조정하세요.
- `edits.patterns`에 `{"e2e/": ["*.spec.ts"]}`를 지정하면 해당 디렉터리 바로 아래의 일치하는 파일만 편집합니다. 대소문자를 구분하며 하위 디렉터리는 포함하지 않습니다. 상위와 하위 디렉터리의 패턴을 중첩해서 지정하면 설정을 거부합니다. `patterns`는 쓰기에만 적용하므로 기존 조회 범위 안의 도우미 파일을 읽을 수 있습니다. 확장자·제외 조건과 보호 규칙은 조회에도 적용합니다. 패턴에는 영문·숫자와 점, 밑줄, 하이픈, 단일 별표를 사용할 수 있습니다. 두 설정 모두 기존 허용 범위를 좁힙니다.
- 편집, 포맷 결과, 기준 갱신 및 게시 직전의 변경 경로를 검사합니다. 삭제도 검사하며 이름 변경은 원래 경로와 새 경로를 모두 확인합니다.
