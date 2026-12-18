#!/usr/bin/env python3
"""Vision Bridge 的本地 OCR：输入图片路径，stdout 只输出识别到的文字。"""
import sys
import logging

# stdout 强制 UTF-8，避免 Windows GBK 导致中文乱码（Node 侧按 UTF-8 读取）
try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

# 关掉 rapidocr/onnxruntime 的 INFO 日志，避免污染 stdout/stderr
logging.disable(logging.INFO)

def main():
    if len(sys.argv) < 2:
        print("[Vision Bridge: 缺少图片路径]", end="")
        return
    path = sys.argv[1]
    try:
        from rapidocr import RapidOCR
        engine = RapidOCR()
        result = engine(path)
        # rapidocr 3.x 返回 RapidOCROutput，文字在 .txts；兼容旧版元组
        if hasattr(result, "txts"):
            texts = list(result.txts or [])
        elif isinstance(result, tuple):
            rows = result[0] or []
            texts = [str(r[1]) for r in rows if isinstance(r, (list, tuple)) and len(r) >= 2]
        else:
            texts = []
        texts = [str(t).strip() for t in texts if str(t).strip()]
        if not texts:
            print("[Vision Bridge: 图片里没有识别到文字]", end="")
            return
        print("\n".join(texts), end="")
    except Exception as e:
        print(f"[Vision Bridge: OCR 失败: {e}]", end="")

if __name__ == "__main__":
    main()
