import { ArrowLeft } from "lucide-react";
import { Link } from "react-router";
import "./studio-opening.css";

export function StudioOpening({ back }: { back?: { to: string; label: string } }) {
    return (
        <section className="drama-studio-opening" role="status" aria-busy="true" aria-label="正在打开制作台">
            <header>
                {back ? (
                    <Link to={back.to} replace viewTransition aria-label={back.label}>
                        <ArrowLeft aria-hidden />
                    </Link>
                ) : null}
                <span>正在打开制作台…</span>
            </header>
            <div className="drama-opening-body" aria-hidden="true">
                <aside>
                    <i />
                    <i />
                    <i />
                </aside>
                <div>
                    <i />
                    <i />
                    <i />
                </div>
            </div>
        </section>
    );
}
