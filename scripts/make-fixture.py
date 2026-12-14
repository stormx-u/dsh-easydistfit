"""Generate the .xlsx fixture used by scripts/xlsx-read-test.mjs.

Run with the bundled Office python (openpyxl available):
  python scripts/make-fixture.py
"""
import datetime
import os

from openpyxl import Workbook

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "fixtures", "sample.xlsx")

wb = Workbook()
data = wb.active
data.title = "数据"
data.append(["木材", "塑料", "纤维", "日期"])
rows = [
    (38.2, 21.4, 55.1, datetime.date(2026, 3, 1)),
    (40.1, 22.8, 57.3, datetime.date(2026, 3, 2)),
    (36.8, None, 53.9, datetime.date(2026, 3, 3)),
    (39.5, 23.1, 56.4, datetime.date(2026, 3, 4)),
    (41.2, 21.7, None, datetime.date(2026, 3, 5)),
    (37.4, 22.2, 54.6, datetime.date(2026, 3, 6)),
    (38.9, 24.0, 55.8, datetime.date(2026, 3, 7)),
    (40.6, 21.1, 57.9, datetime.date(2026, 3, 8)),
    (36.2, 23.5, 52.7, datetime.date(2026, 3, 9)),
    (39.1, 22.4, 56.1, datetime.date(2026, 3, 10)),
    (41.8, None, 58.4, datetime.date(2026, 3, 11)),
    (37.9, 22.9, "N/A", datetime.date(2026, 3, 12)),
]
for row in rows:
    data.append(list(row))

notes = wb.create_sheet("说明")
notes.append(["这是说明页，没有数值"])
notes.append(["导入时应自动选中「数据」工作表"])
notes.append([])
notes.append(["第三行是空行"])

os.makedirs(os.path.dirname(OUT), exist_ok=True)
wb.save(OUT)
print("wrote", OUT, os.path.getsize(OUT), "bytes")
