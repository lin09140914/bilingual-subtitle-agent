# agent_proto.py（prototype v0.1）
# 目的：先驗證「依使用者程度篩選要收進筆記的單字、並排除已學過的詞」這個核心邏輯。
# 尚未接 LLM 與 Chrome 外掛；下方難度表為示意用假資料。

WORDS = {  # 難度 1(易) ~ 5(難)
    "勉強": 1,
    "経験": 3,
    "諦める": 4,
    "曖昧": 5,
}


def pick_notes(words, user_level, known=()):
    """收錄難度落在 [level, level+1] 且尚未學過的詞。"""
    return [
        w for w in words
        if w in WORDS
        and w not in known
        and user_level <= WORDS[w] <= user_level + 1
    ]


if __name__ == "__main__":
    sentence = ["勉強", "経験", "諦める", "曖昧"]
    for lv in (1, 4):
        print(f"程度 {lv}:", pick_notes(sentence, lv))
    print("程度 1，已學過勉強:", pick_notes(sentence, 1, known={"勉強"}))
