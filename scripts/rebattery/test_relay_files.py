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
