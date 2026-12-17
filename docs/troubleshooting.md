# 중단 원인과 복구

이슈 진행 댓글과 Job Summary에서 실행 ID·시도·HEAD·상태를 확인합니다. `automation_halt`가 있으면 `stage`, `phase`, `status`, `code`를 대조합니다. `input_limit`은 `size`와 `limit`을 바이트로, `output_limit`은 `limit`을 토큰으로 표시합니다. 직접 저장한 대기·중단 상태는 이 로그가 없을 수 있습니다. [실행과 이슈 상태](operations.md#진행과-관측)를 함께 확인하세요.

## 사유별 조치

| 주요 사유 코드                                                                              | 우선 확인할 조치                                                                                          |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `input_limit`                                                                               | 요청 입력 바이트와 상한을 비교하고 탐색 범위와 누적 맥락 확인                                             |
| `output_limit`                                                                              | 요청별 출력 토큰 상한과 작업 분할 가능성 확인                                                             |
| `merge_ci`                                                                                  | [머지 후 필수 CI 확인](#머지-후-필수-ci-확인)                                                             |
| `dependency_reference`, `dependency_order`                                                  | [선행 작업 호환성](#선행-작업-호환성)                                                                     |
| `dispatch_incomplete`                                                                       | 대조 로그와 요약에서 거부된 이슈와 사유를 찾고 기존 실행을 대조한 뒤 누락분만 처리                        |
| `strict_checks`                                                                             | [Ruleset](adoption.md#연동-목록)의 최신 기준 강제와 필수 Job 등록을 확인                                  |
| `manual_input`                                                                              | 새 수동 실행, 재개 선택, 서명 상태와 미확정 쓰기, 승인 대상 중복을 확인합니다.                            |
| `ci_candidate`, `ci_attempt`                                                                | 최신 기준·HEAD의 리뷰와 실패 실행 ID/시도, 실패 요약과 요청 잔여량을 확인합니다.                          |
| `review_candidate`                                                                          | 전체 HEAD, 검증 증거, 실행 횟수 소진과 모델 요청 잔여량을 확인합니다.                                     |
| `missing_validation`                                                                        | 기준과 HEAD에 맞는 게시 전 검증 증명이 필요합니다. 검증되지 않은 후보를 승인하지 마세요.                  |
| `building_preview`, `preview_limit`                                                         | 현재 HEAD의 CI 산출물·배포 상태를 확인합니다. 한도에 도달하면 결과물을 준비한 뒤 수동 재개합니다.         |
| `waiting_preview`                                                                           | 이슈에 게시된 현재 결과물을 확인하고 라벨을 제거합니다. 이미 제거했으면 다시 붙여 제거합니다.             |
| `manual_release`                                                                            | 쓰기 권한자가 수동 머지 보류 라벨을 다시 붙여 해제한 뒤 수동 재개합니다.                                  |
| `preview_config`, `preview_host`                                                            | 산출물 이름·배포 환경·호스트와 아래 Vercel 점검 항목을 확인합니다. 정책 변경 시 기존 작업을 인계합니다.   |
| `review_read_only`                                                                          | 리뷰 전용 경로가 protect에 포함된 정확한 파일인지, 내장 보호 대상인지 확인합니다.                         |
| `existing_only`                                                                             | 기준 커밋의 기존 파일 내용만 변경하도록 요청 범위를 확인합니다.                                           |
| `edit_config`, `dependency_config`                                                          | 편집 경로·중첩 패턴과 선행 작업 옵션의 형식을 확인합니다.                                                 |
| `policy_version`                                                                            | 설정과 세 호출부의 v2 전환 여부를 확인합니다.                                                             |
| `duplicate_summary`                                                                         | 상위 진행 댓글이 여러 개입니다. 담당자가 원본과 이력을 대조해 진행 표시를 하나만 남긴 뒤 다시 대조합니다. |
| `missing_model`, `missing_key`, `target_access`, `github_401`, `github_403`                 | 변수, Environment 범위와 역할별 권한 확인                                                                 |
| `provider_quota`, `provider_timeout`, `provider_transport`, `provider_<HTTP 상태>`          | 결제·한도 또는 실패한 시도 확인. 짧은 일시적 429·503·529만 한 번 재시도                                   |
| `github_unavailable`                                                                        | GitHub REST GET 재시도에서도 연결·DNS 오류 등이 발생함. 연결 복구와 마지막 상태를 확인하고 수동 재개      |
| `validation_missing`, `validation_unavailable`, `baseline_failed`, `format_scope`           | 검증 명령·이미지·기준의 실패·포맷 범위 확인. 게시 전 검사를 생략하지 않음                                 |
| `budget_exhausted`, `repeated_review`, `developer_blocked`, `review_blocked`                | 범위 축소와 직접 검토. 남은 예산이 없으면 기존 작업을 정리하고 별도 승인                                  |
| `scope_changed`, `policy_changed`, `sequence_changed`, `dependency_cycle`                   | 변경 전 요청·정책·선행 관계와 비교. 기존 결과를 새 요청에 재사용하지 않음                                 |
| `state_incompatible`, `duplicate_state`, `head_changed`, `pr_changed`                       | 자동 재시도 중지. 기존 기록과 실제 원격 상태를 확인한 뒤 담당자가 인계                                    |
| `uncertain_push`, `uncertain_pr`, `uncertain_ready`, `uncertain_merge`, `close_unconfirmed` | 실제 브랜치, PR 대상·HEAD, Draft 여부, 머지 SHA와 완료 종료를 확인                                        |
| `manual_merge`, `ci_running`, `ci_unknown`, `required_ci_failed`                            | 수동 머지 여부, 해당 HEAD의 최신 PR 실행과 필수 Job 확인                                                  |

## 수동 재개

수동 확인이 필요하면 최신 실행과 원격 결과를 대조하고 원인을 해소한 뒤 쓰기 권한자가 기본 브랜치의 `AI 자동 개발`에서 `issue`를 지정하고 `resume=true`를 선택합니다. 이 선택은 불명확했던 쓰기가 미반영임을 따로 확인했다는 뜻입니다. 승인·대상·검증·누적 한도는 그대로 적용됩니다.

추가 입력은 쓰기 권한자가 기본 브랜치에서 새 수동 실행을 시작하고 `resume=true`를 선택한 경우에만 사용합니다. 미확정 쓰기가 남아 있으면 먼저 일반 재개로 대조하세요. 개발 메모와 함께 아래 승인 대상 중 하나만 지정할 수 있습니다.

- `development_note`는 최대 2,000자로 이번 실행에서 개발 모델에만 전달됩니다. 개발 요청 시 최근 메모의 실행 ID와 앞뒤 공백을 제거한 메모의 SHA-256을 서명 상태와 진행 댓글에 남깁니다. 승인이나 검증을 대신하지 않습니다. 비밀과 개인정보를 넣지 마세요.
- `review_head`에 현재 PR의 전체 HEAD SHA를 지정하면 실행 횟수를 소진한 미승인 후보의 독립 리뷰를 이슈당 한 번 더 요청할 수 있습니다. 기준·HEAD와 일치하는 서명된 검증 근거가 필요합니다.
- `manual_ci_attempt`에는 `ci_failed` 상태에서 현재 PR과 HEAD의 필수 워크플로 최신 실패 실행 ID와 시도를 `123456/2` 형식으로 입력합니다. 기준이 최신이고 모델 요청 한도가 남아 있을 때만 이슈당 한 번 추가 수정을 예약합니다. 해당 시도의 실패 Job과 단계 이름을 개발 모델에 전달합니다. 원본 로그는 전달하지 않습니다. 실패 Job이 없으면 `development_note`에 민감 정보를 제외한 실패 요약을 적어야 합니다. 게시 전 실패 근거를 다시 확인하며 새 HEAD는 격리 검사와 독립 리뷰, CI를 다시 거칩니다.
- `confirm_sequence`는 [순서 재확정 절차](operations.md#실행-승인)를 따릅니다.

추가 시도는 개발 또는 리뷰를 시작하기 전에 차감합니다. 기존 모델 요청·보완·게시 한도는 초기화하지 않습니다. 독립 리뷰에는 검증한 기준과 HEAD, 설정에 명시된 검사 단계 이름·명령과 단계별 성공을 제공합니다. 복합 명령의 개별 결과나 PR CI를 추정하지 않습니다. 검사 명령에는 비밀을 포함하지 마세요.

서명이 없거나 정책·요청·누적 한도를 안전하게 인계할 수 없는 경우 수동 재개로 이를 우회할 수 없습니다. 기존 기록을 보존하고 담당자가 완료하거나 정리한 뒤 필요한 작업만 새 이슈로 승인합니다.

## 머지 후 필수 CI 확인

머지 전에는 실행에 직접 연결된 PR 번호와 HEAD가 일치해야 합니다. 머지 후 완료 처리와 순차 검증에서는 GitHub가 실행의 PR 연결을 빈 배열로 반환할 수 있습니다. 이때 최종 HEAD에 연결된 PR이 대상 한 건뿐이고 저장소·기준 브랜치·작업 브랜치가 일치하며 PR 생성부터 머지 사이에 생성된 실행만 대체 근거로 사용합니다.

같은 워크플로와 HEAD의 적격 실행 중 최신 실행을 먼저 선택하고 해당 시도의 필수 Job을 검사합니다. 최신 실행이 실패하거나 필수 Job이 누락돼도 과거 성공으로 대체하지 않습니다.

최종 HEAD에 연결된 PR이 여러 건이면 대체 검증을 보류합니다. 이때 자식 종료는 `needs_human · merge_ci`에서 멈추고 순차 작업은 선행 완료를 기다립니다. `GET /repos/{owner}/{repo}/commits/{head_sha}/pulls`의 전체 목록과 최신 CI 실행의 PR 번호·HEAD·필수 Job을 대조하세요. 직접 연결이 복구되거나 대상 PR 한 건만 확인되고 나머지 조건도 충족되면 해당 자식 이슈를 수동 재개하세요. 연결이 계속 모호하면 반복 실행하지 말고 PR 번호와 실행 ID를 기록해 유지보수자에게 인계하세요. 머지 직후에는 이 근거가 잠시 조회되지 않을 수 있어, 판정이 확인 불가일 때만 5초 간격으로 최대 세 번 다시 조회한 뒤 `merge_ci`로 전환합니다. 실패·취소·진행 중 판정은 다시 조회하지 않습니다.

## 선행 작업 호환성

`waiting_dependency`에서는 대상 PR의 실제 머지 여부, 현재 기본 브랜치에서 도달 가능한 머지 커밋, 이슈의 완료 사유와 종료 PR을 확인합니다. 정기 대조는 조건이 충족되면 기존 승인 작업을 재개합니다. `dependency_reference`는 잘못된 선언이나 자기 참조, `dependency_order`는 순서 충돌, `dependency_cycle`은 순환을 나타냅니다. 본문을 고치면 기존 승인이 무효가 되므로 작업과 사용량을 대조한 후 다시 승인합니다. 기존 완료 기록으로 후속 작업이 가능해도 상위 자동 종료에는 서명된 하위 작업 완료가 필요합니다.

## GitHub 연결 오류

GitHub REST GET은 응답 전에 `EPIPE`, `ECONNRESET`, `UND_ERR_SOCKET`, `ETIMEDOUT`, `UND_ERR_CONNECT_TIMEOUT`이 발생하면 새 연결로 한 번 재시도합니다. 두 시도는 30초 제한을 공유하며, 요청이 취소됐거나 30초가 지났으면 재시도하지 않습니다. 쓰기 요청과 GraphQL, HTTP 오류, 응답 본문 오류에는 이 재시도를 적용하지 않습니다. Actions 로그의 `github_request`에서 요청 종류와 첫 요청부터의 경과 시간(`elapsedMs`), 재시도 결과를 확인할 수 있습니다. 최초 요청과 새 연결 모두 `User-Agent: ai-dev-workflows`를 보내며, 재시도 응답에는 HTTP 상태 코드(`httpStatus`)를 기록합니다.

재시도는 Node.js 전역 에이전트를 사용하지 않는 일회용 HTTPS 연결입니다. 프록시가 필수인 자체 호스팅 러너에서는 전역 에이전트나 환경 변수의 프록시 설정이 적용되지 않을 수 있으므로 도입 전에 재시도 경로를 확인하세요.

연결 장애로 `failed`가 저장되면 수동 재개가 필요합니다. 상태 저장도 실패하면 대조 워크플로가 마지막 저장 상태를 기준으로 중단된 작업을 재개할 수 있으므로 수동 실행 전에 진행 중인 실행을 확인하세요.

## 프리뷰 검증

[Actions 검증 게시](configuration.md#작업-브랜치-프리뷰-연결)에서는 두 작성자가 모두 `github-actions[bot]`인지 확인합니다. Status의 `log_url`이 가리키는 지정 워크플로가 기본 브랜치에서 성공했고 현재 시도에 해당하는 검증 아티팩트가 하나만 남아 있어야 합니다. 누락·만료되면 프로젝트에서 배포를 다시 검증하고 게시하세요.

Vercel 직접 게시가 보류되면 Deployment와 최신 Status의 작성자가 모두 `vercel[bot]`(Bot, ID 35613825)이고 최신 상태가 `success`인지 확인합니다. URL의 프로젝트·소유자와 빌드 ID(소문자 영숫자 9자리)를 확인합니다. 봇 ID나 주소 규격 변경이 의심되면 실제 응답을 `src/preview.ts` 및 `src/policy.ts`와 대조합니다.
