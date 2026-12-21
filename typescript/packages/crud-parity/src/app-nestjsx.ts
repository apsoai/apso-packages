/**
 * Reference app: @nestjsx/crud 4.5.0 — the parity baseline.
 */
import { Controller, Injectable, Module, UseGuards } from '@nestjs/common';
import { InjectRepository, TypeOrmModule } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { Crud, CrudAuth } from '@nestjsx/crud';
import { TypeOrmCrudService } from '@nestjsx/crud-typeorm';
import { ALL_ENTITIES, Author, Comment, Listing, Memo, Post, Review } from './entities';
import {
  AUTHOR_CRUD_QUERY,
  CACHED_POST_QUERY,
  COMMENT_CRUD_QUERY,
  EXCLUDED_AUTHOR_QUERY,
  MEMO_CRUD_QUERY,
  NESTED_POST_PARAMS,
  OVERRIDE_ROUTES,
  POST_CRUD_QUERY,
  REVIEW_CRUD_QUERY,
  SCOPED_AUTH,
  SECURE_ROUTES,
  SHALLOW_AUTHOR_QUERY,
  SHALLOW_ROUTES,
} from './crud-config';
import { HeaderGuard } from './auth';

@Injectable()
export class NxPostService extends TypeOrmCrudService<Post> {
  constructor(@InjectRepository(Post) repo: Repository<Post>) {
    super(repo);
  }
}

@Crud({
  model: { type: Post },
  query: POST_CRUD_QUERY,
})
@Controller('posts')
export class NxPostController {
  constructor(public service: NxPostService) {}
}

@Injectable()
export class NxCommentService extends TypeOrmCrudService<Comment> {
  constructor(@InjectRepository(Comment) repo: Repository<Comment>) {
    super(repo);
  }
}

@Crud({
  model: { type: Comment },
  query: COMMENT_CRUD_QUERY,
})
@Controller('comments')
export class NxCommentController {
  constructor(public service: NxCommentService) {}
}

@Injectable()
export class NxAuthorService extends TypeOrmCrudService<Author> {
  constructor(@InjectRepository(Author) repo: Repository<Author>) {
    super(repo);
  }
}

@Crud({
  model: { type: Author },
  query: AUTHOR_CRUD_QUERY,
})
@Controller('authors')
export class NxAuthorController {
  constructor(public service: NxAuthorService) {}
}

@Injectable()
export class NxReviewService extends TypeOrmCrudService<Review> {
  constructor(@InjectRepository(Review) repo: Repository<Review>) {
    super(repo);
  }
}

@Crud({
  model: { type: Review },
  query: REVIEW_CRUD_QUERY,
})
@Controller('reviews')
export class NxReviewController {
  constructor(public service: NxReviewService) {}
}

@UseGuards(HeaderGuard)
@Crud({
  model: { type: Post },
  query: POST_CRUD_QUERY,
  routes: SECURE_ROUTES,
})
@Controller('secure-posts')
export class NxSecurePostController {
  constructor(public service: NxPostService) {}
}

@Crud({
  model: { type: Post },
  query: POST_CRUD_QUERY,
})
@CrudAuth(SCOPED_AUTH)
@Controller('scoped-posts')
export class NxScopedPostController {
  constructor(public service: NxPostService) {}
}

@Crud({
  model: { type: Author },
  query: EXCLUDED_AUTHOR_QUERY,
})
@Controller('excluded-authors')
export class NxExcludedAuthorController {
  constructor(public service: NxAuthorService) {}
}

@Crud({
  model: { type: Post },
  query: CACHED_POST_QUERY,
})
@Controller('cached-posts')
export class NxCachedPostController {
  constructor(public service: NxPostService) {}
}

@Crud({
  model: { type: Post },
  query: POST_CRUD_QUERY,
  params: NESTED_POST_PARAMS,
})
@Controller('authors/:authorId/posts')
export class NxAuthorPostController {
  constructor(public service: NxPostService) {}
}

@Crud({
  model: { type: Post },
  query: POST_CRUD_QUERY,
  params: NESTED_POST_PARAMS,
  routes: OVERRIDE_ROUTES,
})
@Controller('override-authors/:authorId/posts')
export class NxOverrideAuthorPostController {
  constructor(public service: NxPostService) {}
}

@Crud({
  model: { type: Author },
  query: SHALLOW_AUTHOR_QUERY,
  routes: SHALLOW_ROUTES,
})
@Controller('shallow-authors')
export class NxShallowAuthorController {
  constructor(public service: NxAuthorService) {}
}

@Injectable()
export class NxMemoService extends TypeOrmCrudService<Memo> {
  constructor(@InjectRepository(Memo) repo: Repository<Memo>) {
    super(repo);
  }
}

@Crud({
  model: { type: Memo },
  query: MEMO_CRUD_QUERY,
})
@Controller('memos')
export class NxMemoController {
  constructor(public service: NxMemoService) {}
}

@Crud({
  model: { type: Memo },
  query: MEMO_CRUD_QUERY,
})
@CrudAuth(SCOPED_AUTH)
@Controller('scoped-memos')
export class NxScopedMemoController {
  constructor(public service: NxMemoService) {}
}

@Injectable()
export class NxListingService extends TypeOrmCrudService<Listing> {
  constructor(@InjectRepository(Listing) repo: Repository<Listing>) {
    super(repo);
  }
}

@Crud({
  model: { type: Listing },
})
@Controller('listings')
export class NxListingController {
  constructor(public service: NxListingService) {}
}

@Crud({
  model: { type: Listing },
})
@CrudAuth(SCOPED_AUTH)
@Controller('scoped-listings')
export class NxScopedListingController {
  constructor(public service: NxListingService) {}
}

export function buildNestjsxModule(dataSourceFactory: () => Promise<DataSource>) {
  @Module({
    imports: [
      TypeOrmModule.forRootAsync({
        useFactory: () => ({}) as any,
        dataSourceFactory: async () => dataSourceFactory(),
      }),
      TypeOrmModule.forFeature(ALL_ENTITIES),
    ],
    controllers: [
      NxPostController,
      NxCommentController,
      NxAuthorController,
      NxReviewController,
      NxSecurePostController,
      NxScopedPostController,
      NxExcludedAuthorController,
      NxCachedPostController,
      NxAuthorPostController,
      NxOverrideAuthorPostController,
      NxShallowAuthorController,
      NxMemoController,
      NxScopedMemoController,
      NxListingController,
      NxScopedListingController,
    ],
    providers: [NxPostService, NxCommentService, NxAuthorService, NxReviewService, NxMemoService, NxListingService, HeaderGuard],
  })
  class NestjsxAppModule {}
  return NestjsxAppModule;
}
