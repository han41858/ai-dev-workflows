# 브라우저 검증

호출자가 보유한 과제와 평가 검사를 `browser53`에 제공합니다. 후보는 네트워크가 차단된 Docker의 Chromium에서 실행합니다. 평가 컨트롤러와 패키지는 읽기 전용입니다. 기준 답안과 채점용 입력은 호출자가 보관합니다.

`npm ci --prefix benchmarks/browser --ignore-scripts`로 고정 의존성을 설치합니다. 이전 개발 2차와 동일한 컨테이너 이미지를 준비하고 `browser53(fixture, changes)`를 실행합니다.
