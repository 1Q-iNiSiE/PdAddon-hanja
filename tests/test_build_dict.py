"""tools/build_dict.py의 규칙 함수와, 커밋된 확장 사전이 고정된 원본으로 만들어졌는지 검사합니다."""

from __future__ import annotations

import importlib.util
import unittest

from _fake_core import ROOT

spec = importlib.util.spec_from_file_location("hanja_build_dict", ROOT / "tools" / "build_dict.py")
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)


class DueumTest(unittest.TestCase):
    def test_rieul_to_ieung(self):
        self.assertTrue(build.is_dueum_of("력사", "역사"))
        self.assertTrue(build.is_dueum_of("량심", "양심"))

    def test_rieul_to_nieun(self):
        self.assertTrue(build.is_dueum_of("라각", "나각"))
        self.assertTrue(build.is_dueum_of("래일", "내일"))

    def test_nieun_to_ieung(self):
        self.assertTrue(build.is_dueum_of("녀자", "여자"))
        self.assertFalse(build.is_dueum_of("나각", "아각"))  # ㄴ+ㅏ는 두음법칙 대상 아님

    def test_other_differences_are_not_dueum(self):
        self.assertFalse(build.is_dueum_of("복활", "부활"))
        self.assertFalse(build.is_dueum_of("가곽", "가확"))
        self.assertFalse(build.is_dueum_of("여자", "여자"))


class ResolveReadingsTest(unittest.TestCase):
    def test_drops_pre_dueum_form(self):
        self.assertEqual(build.resolve_readings(["녀자", "여자"]), ["여자"])

    def test_keeps_ambiguous_readings(self):
        self.assertEqual(build.resolve_readings(["복활", "부활"]), ["복활", "부활"])

    def test_single(self):
        self.assertEqual(build.resolve_readings(["음악"]), ["음악"])


class BuiltFileTest(unittest.TestCase):
    def test_ext_db_built_from_pinned_sources(self):
        meta = {}
        in_meta = False
        with (ROOT / "data" / "hanja_ext.txt").open("r", encoding="utf-8") as f:
            for raw in f:
                line = raw.rstrip("\r\n")
                if line.startswith("[") and line.endswith("]"):
                    in_meta = line == "[meta]"
                    if not in_meta and meta:
                        break
                    continue
                if in_meta and "\t" in line:
                    k, v = line.split("\t", 1)
                    meta[k] = v
        self.assertEqual(meta["libhangul_commit"], build.LIBHANGUL_COMMIT)
        self.assertEqual(meta["unihan_version"], "18.0.0")
        self.assertIn("BSD", meta["license"])
        self.assertIn("Unicode License", meta["license"])


if __name__ == "__main__":
    unittest.main()
