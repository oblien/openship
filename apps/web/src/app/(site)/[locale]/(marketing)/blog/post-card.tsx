import type { AppLocale } from "@repo/core/locale";
import Image from "next/image";
import { Icon } from "@repo/ui/icons";
import { Link } from "@/i18n/Link";
import { useCopy } from "@/i18n/use-copy";
import { blogScreenshot, blogDate, type BlogPost } from "@/lib/blog";

export function PostScreenshot({
  post,
  article = false,
  featured = false,
}: {
  post: BlogPost;
  article?: boolean;
  featured?: boolean;
}) {
  const src = blogScreenshot(post);
  const image = (
    <Image
      src={src}
      alt={article ? post.data.imageAlt : ""}
      width={1200}
      height={720}
      sizes={
        featured || article ? "(max-width: 860px) 94vw, 600px" : "(max-width: 680px) 94vw, 400px"
      }
      loading={featured || article ? "eager" : "lazy"}
    />
  );
  if (article) {
    return (
      <a className="post-art" href={src} data-topic={post.data.category}>
        {image}
        <Icon name="expand" size={16} aria-hidden="true" />
      </a>
    );
  }
  return (
    <div className="post-art" data-topic={post.data.category}>
      {image}
    </div>
  );
}

export function PostCard({
  post,
  locale,
  featured = false,
}: {
  post: BlogPost;
  locale: AppLocale;
  featured?: boolean;
}) {
  const copy = useCopy();
  const { title, description, category, date } = post.data;
  return (
    <Link
      className={featured ? "post-card post-feature" : "post-card"}
      href={post.url}
      prefetch={false}
    >
      <PostScreenshot post={post} featured={featured} />
      <div className="post-summary">
        <div className="post-byline">
          <span>{copy(category || "Post")}</span>
          {date && <time dateTime={date}>{blogDate(date, locale)}</time>}
        </div>
        <h2>{title}</h2>
        {description && <p>{description}</p>}
        {featured && (
          <span className="post-action">
            {copy("Read article")}
            <Icon name="arrow-right" size={17} aria-hidden="true" />
          </span>
        )}
      </div>
    </Link>
  );
}
