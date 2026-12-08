"""코어 앱 없이 router.py / hooks.py를 불러오기 위한 가짜 backend.addons.sdk 모듈.

stubs/backend/addons/sdk.py는 타입 힌트용이라 실제로 동작하지 않으므로,
테스트에 필요한 최소 동작(라우트 데코레이터, 설정 저장소, 서재 데이터 폴더)만 흉내 냅니다.
fastapi가 설치되어 있지 않아도 테스트가 돌도록 fastapi.Request도 가짜로 채웁니다.
"""

from __future__ import annotations

import importlib.util
import shutil
import sys
import tempfile
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
_SHARED_PC_DIR = Path(tempfile.mkdtemp(prefix="hanja_pc_cache_"))


class FakeRouter:
    def __init__(self) -> None:
        self.routes: dict[tuple[str, str], tuple[object, object]] = {}

    def _deco(self, method: str, path: str, level: object):
        def wrap(fn):
            self.routes[(method, path)] = (fn, level)
            return fn
        return wrap

    def get(self, path, *, level=2, **_kw):
        return self._deco("GET", path, level)

    def post(self, path, *, level=2, **_kw):
        return self._deco("POST", path, level)

    def delete(self, path, *, level=2, **_kw):
        return self._deco("DELETE", path, level)


class FakeSettings:
    def __init__(self) -> None:
        self.data: dict[str, str] = {}

    def get(self, key: str, default: str = "") -> str:
        return self.data.get(key, default)

    def set(self, key: str, value: str) -> None:
        self.data[key] = value


class FakeSdk:
    def __init__(self, addon_id: str) -> None:
        self.id = addon_id
        self.settings = FakeSettings()
        self._lib_dir = Path(tempfile.mkdtemp(prefix="hanja_test_"))
        self._router = FakeRouter()

    def router(self) -> FakeRouter:
        return self._router

    def library_dir(self, create: bool = True) -> Path:
        """실제 코어 규격: <서재>/addons/<id>/"""
        if create:
            self._lib_dir.mkdir(parents=True, exist_ok=True)
        return self._lib_dir

    def library_data_dir(self, create: bool = True) -> Path:
        """library_dir() 별칭 (코어 sdk.py와 동일)."""
        return self.library_dir(create=create)

    def pc_dir(self, create: bool = True) -> Path:
        """이 PC 로컬 캐시 디렉터리 (코어 sdk.py와 동일)."""
        if create:
            _SHARED_PC_DIR.mkdir(parents=True, exist_ok=True)
        return _SHARED_PC_DIR

    def delete_library_data(self) -> bool:
        """서재의 addons/<id>/ 폴더를 삭제 (코어 sdk.py와 동일)."""
        if self._lib_dir.exists():
            shutil.rmtree(self._lib_dir, ignore_errors=True)
            return True
        return False


def install() -> None:
    sdk_mod = types.ModuleType("backend.addons.sdk")
    sdk_mod.Sdk = FakeSdk
    sys.modules.setdefault("backend", types.ModuleType("backend"))
    sys.modules.setdefault("backend.addons", types.ModuleType("backend.addons"))
    sys.modules["backend.addons.sdk"] = sdk_mod
    try:
        import fastapi  # noqa: F401
    except ImportError:
        fa = types.ModuleType("fastapi")
        fa.Request = object

        class HTTPException(Exception):
            def __init__(self, status_code, detail=None):
                super().__init__(detail)
                self.status_code, self.detail = status_code, detail

        fa.HTTPException = HTTPException
        sys.modules["fastapi"] = fa


def load(module_name: str):
    install()
    spec = importlib.util.spec_from_file_location(f"hanja_{module_name}", ROOT / f"{module_name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod
