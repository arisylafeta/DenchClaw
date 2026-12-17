from pathlib import Path

import relay_files as rf


def W(text, x=0, line=("1", "1", "1")):
    return {"line": line, "x": x, "y": 0, "w": 10, "h": 10, "text": text}


def covered(words, terms=(), phones=()):
    return [w["text"] for w, _ in rf.to_cover(words, list(terms), list(phones))]


def test_autel_fields_are_covered_anywhere_on_the_line_and_the_battery_data_is_not():
    # Two columns on one OCR line: "Scanner: MaxiSys MS909S2&EV   Serial Number: V92GS7C02188"
    line = [W("Scanner:"), W("MaxiSys"), W("MS909S2&EV"), W("Serial"), W("Number:"), W("V92GS7C02188")]
    assert covered(line) == ["V92GS7C02188"]
    header = [W("Creation"), W("Date:"), W("2026-09-02"), W("09:54:54"), W("Report"), W("ID:"), W("MAXIA20260902095454")]
    assert covered(header) == ["2026-09-02", "09:54:54", "MAXIA20260902095454"]
    assert covered([W("License"), W("Plate:"), W("40094182")]) == ["40094182"]
    assert covered([W("Cell"), W("maximum"), W("voltage:"), W("3.331V")]) == []
    assert covered([W("Name:"), W("--")]) == []  # an empty field stays as it is


def test_the_senders_name_company_and_phone_are_covered():
    terms = ["lkqsynetiq.co.uk", "lkqsynetiq", "ricki mayhew", "mayhew", "synetiq"]
    assert covered([W("Tested"), W("by"), W("Ricki"), W("Mayhew,"), W("LKQ"), W("Synetiq")], terms) == ["Ricki", "Mayhew,", "Synetiq"]
    assert covered([W("Call"), W("+44"), W("1388"), W("123456")], (), ["441388123456"[-9:]]) == ["+44", "1388", "123456"]


def test_a_cleaned_file_gets_a_neutral_name():
    terms = ["synetiq", "lkqsynetiq"]
    assert rf.neutral_name("MODEL 3 2532244 - 13236081.pdf", terms, None) == "Model 3.pdf"
    assert rf.neutral_name("GTV_40094182.pdf", ["gtv"], None) == "Document.pdf"
    assert rf.neutral_name("x.pdf", [], "Test report - Kia EV6 77.4 kWh") == "Test report - Kia EV6 77.4 kWh.pdf"


def test_a_qr_code_is_found_and_text_is_not():
    from PIL import Image, ImageDraw
    import random
    random.seed(1)
    img = Image.new("RGB", (600, 400), "white")
    d = ImageDraw.Draw(img)
    for y in range(20, 380, 18):  # lines of "text"
        d.text((20, y), "Total voltage 359.48V  Cell max 3.331V  Modules 4", fill="black")
    for gy in range(25):  # a 25x25-module code at (420, 120), 5 px a module
        for gx in range(25):
            if random.random() < 0.5:
                d.rectangle([420 + gx * 5, 120 + gy * 5, 424 + gx * 5, 124 + gy * 5], fill="black")
    boxes = rf.qr_boxes(img)
    assert len(boxes) == 1
    x0, y0, x1, y1 = boxes[0]
    assert 380 <= x0 <= 440 and 90 <= y0 <= 140 and x1 >= 520 and y1 >= 220


def test_an_upload_must_be_a_real_file_inside_the_uploads_folder(tmp_path):
    root = tmp_path / "uploads"; (root / "s1").mkdir(parents=True)
    good = root / "s1" / "0364132a-Flight receipt.pdf"; good.write_bytes(b"%PDF-1.4 x")
    outside = tmp_path / "secret.pdf"; outside.write_bytes(b"%PDF x")
    link = root / "s1" / "link.pdf"; link.symlink_to(outside)
    assert rf.upload_file(str(good), root) == good.resolve()
    assert "Only files Alex uploaded" in rf.upload_file(str(outside), root)
    assert "Only files Alex uploaded" in rf.upload_file(str(link), root)
    assert "Only files Alex uploaded" in rf.upload_file(str(root / "s1" / ".." / ".." / "secret.pdf"), root)
    assert "full path" in rf.upload_file("s1/x.pdf", root)
    assert "isn't on the server" in rf.upload_file(str(root / "s1" / "gone.pdf"), root)
    script = root / "s1" / "run.sh"; script.write_text("x")
    assert "can't be attached" in rf.upload_file(str(script), root)
    empty = root / "s1" / "empty.pdf"; empty.write_bytes(b"")
    assert rf.upload_file(str(empty), root) == "That file is empty."


def test_an_upload_goes_out_under_a_clean_name():
    p = Path("/u/s1/0364132a-Alex_Reimburse_-_Flight_1.pdf")
    assert rf.upload_name(p, None) == "Alex_Reimburse_-_Flight_1.pdf"
    assert rf.upload_name(p, "Flight receipt 1") == "Flight receipt 1.pdf"
    assert rf.upload_name(p, "Receipt.pdf") == "Receipt.pdf"
    assert rf.upload_name(p, "../../etc/x") == "....etcx.pdf"
