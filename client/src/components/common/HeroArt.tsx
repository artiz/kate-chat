import React from "react";
import classes from "./HeroArt.module.scss";

const PLANES = ["ground", "tail", "bubble", "blue", "ochre", "green", "plum", "bar", "wedge"] as const;

/** Decorative painting: a red AI wedge drives into a speech bubble that is typing an answer */
export const HeroArt: React.FC = () => (
  <div className={classes.frame} aria-hidden="true">
    <div className={classes.art}>
      {PLANES.map(plane => (
        <i key={plane} className={classes[plane]} />
      ))}
      <b className={classes.label}>AI</b>
      <span className={classes.dot} />
      <span className={classes.dot} />
      <span className={classes.dot} />
    </div>
  </div>
);
