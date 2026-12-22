
let currentType = "deposit";

const tabs = document.querySelectorAll(".tab");
const form = document.querySelector("#txForm");
const result = document.querySelector("#result");
const submit = document.querySelector("#submit");
const notice = document.querySelector("#notice");

tabs.forEach(tab => {
    tab.addEventListener("click", () => {

        tabs.forEach(t => t.classList.remove("active"));

        tab.classList.add("active");

        currentType = tab.dataset.type;

        if (currentType === "deposit") {
            notice.textContent =
                "Deposit collection requires ZetuPay integration and customer payment authorization.";

            submit.textContent = "Create Deposit Request";
        } else {
            notice.textContent =
                "The agent must verify and authorize the cash withdrawal before releasing cash.";

            submit.textContent = "Request Cash Withdrawal";
        }

        result.textContent = "";
    });
});

form.addEventListener("submit", async event => {

    event.preventDefault();

    submit.disabled = true;
    result.textContent = "Submitting request...";

    const data = new FormData(form);

    const payload = {
        type: currentType,
        phone: data.get("phone"),
        agentNumber: data.get("agentNumber"),
        storeNumber: data.get("storeNumber"),
        amount: data.get("amount")
    };

    try {

        const response = await fetch("/api/transactions", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify(payload)
        });

        const answer = await response.json();

        if (!response.ok) {
            throw new Error(answer.error || "Request failed");
        }

        result.textContent =
            answer.message +
            " Reference: " +
            answer.transaction.reference;

        form.reset();

    } catch (error) {

        result.textContent = error.message;

    } finally {

        submit.disabled = false;

    }

});
